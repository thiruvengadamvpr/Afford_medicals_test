# Notification System Design

## 1. API Design

The notification system handles three main things: pulling notifications for a student, marking them as read, and letting the backend push new ones out. I structured the endpoints around REST since that's what fits naturally with Express.

### Endpoints

**GET /api/v1/notifications**

This pulls notifications for a student. Pagination is supported because dumping everything at once would be a disaster at scale.

Query params:
- `studentId` - required, identifies which student
- `page` - defaults to 1
- `limit` - defaults to 20, max 50 to prevent abuse
- `isRead` - optional filter, can be true/false/all

Response looks like:
```json
{
  "data": [
    {
      "id": "notif_123abc",
      "studentId": "1042",
      "type": "Placement",
      "message": "Interview with Microsoft scheduled",
      "isRead": false,
      "createdAt": "2026-04-22T17:51:30Z",
      "priority": 10
    }
  ],
  "pagination": {
    "page": 1,
    "limit": 20,
    "total": 156
  }
}
```

Status codes: 200 on success, 401 if the token is missing or invalid, 400 for bad params.

**PATCH /api/v1/notifications/{notificationId}**

Marks a single notification as read. The payload is just:

```json
{
  "isRead": true
}
```

Returns 204 on success, 404 if the notification doesn't exist for that student.

**POST /api/v1/notifications**

The backend calls this when something happens—a placement result, an event announcement, whatever.

```json
{
  "studentId": "1042",
  "type": "Placement",
  "message": "Your interview result is ready",
  "metadata": {
    "companyId": "c123"
  }
}
```

Returns 201 with the created notification object.

**Headers for all requests:**

```
Authorization: Bearer <access_token>
Content-Type: application/json
```

The backend validates the token before processing anything. Missing or expired, we return 401.

### Real-Time Delivery: WebSocket vs Polling

I went with WebSocket here, even though polling would've been simpler. The reason is pretty practical.

With polling, the client asks "do I have new notifications?" every 5-10 seconds. That's hundreds of requests per user per day hitting the database. Multiply that across thousands of concurrent users and you're generating millions of unnecessary queries that accomplish nothing most of the time.

WebSocket keeps a persistent connection open. The server pushes notifications the moment they arrive—no asking, no waiting. It uses less bandwidth and the database doesn't get pounded for no reason.

The connection looks like:

```
wss://domain/api/v1/ws?token=<access_token>&studentId=1042
```

Once connected, the server pushes events in this shape:

```json
{
  "type": "notification:new",
  "data": {
    "id": "notif_123abc",
    "studentId": "1042",
    "message": "Interview scheduled",
    "priority": 10
  }
}
```

If the connection drops, the client can fall back to REST polling temporarily or just reconnect. For always-on delivery, though, WebSocket is the right call.

---

## 2. Database Design

I went with PostgreSQL. It handles the volume well, the indexing story is solid, and transactions matter here—you can't have a partially-saved notification floating around.

### Tables

**notifications**

```sql
CREATE TABLE notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  studentId VARCHAR(50) NOT NULL,
  type VARCHAR(20) NOT NULL,
  message TEXT NOT NULL,
  isRead BOOLEAN DEFAULT false,
  createdAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updatedAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  priority INT DEFAULT 0,
  metadata JSONB DEFAULT '{}'
);
```

The `priority` column stores the computed weight upfront—10 for Placement, 5 for Result, 2 for Event. Storing it instead of computing it on every query is the obvious call when you're dealing with millions of rows.

The `metadata` JSONB field is there for extra stuff like company ID, without forcing a schema change every time requirements shift. PostgreSQL handles JSONB indexing well, so querying on it doesn't tank performance.

**users**

```sql
CREATE TABLE users (
  id VARCHAR(50) PRIMARY KEY,
  email VARCHAR(100) NOT NULL UNIQUE,
  unreadCount INT DEFAULT 0,
  lastSeenAt TIMESTAMP,
  createdAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
```

`unreadCount` is deliberately denormalized. Computing `COUNT(*)` on every inbox load is expensive. The trade-off is that marking notifications as read now needs to update this field too, but in practice that's a small cost compared to what you save on reads.

### Indexes

**On notifications table:**

```sql
CREATE INDEX idx_studentid_isread_createdat 
ON notifications (studentId, isRead, createdAt DESC)
WHERE isDeleted = false;

CREATE INDEX idx_studentid_priority_createdat
ON notifications (studentId, priority DESC, createdAt DESC);

CREATE INDEX idx_createdAt 
ON notifications (createdAt DESC);
```

The first index handles the most common query pattern—unread notifications for a student, newest first. With all three columns in the index, the database finds the rows already in the right order. No separate sort step.

The second one is specifically for the priority inbox. When you want the top 10 most important notifications, the database grabs them in the right order without scanning everything first.

The third is mainly for cleanup—batch deletes of old notifications, archival queries, that kind of thing.

The thing is, indexing everything looks tempting but it's actually harmful. Every index you add slows down writes, because inserting a notification means updating every relevant index too. With 5 million rows already in the table, that overhead is real. So we index only what we actually filter or sort on.

### Scaling Considerations

At 50 million students and 5 million notifications, a single table works but starts showing strain. The real problems are storage, query speed, and write throughput.

**Storage** gets large fast. The solution is archiving—notifications older than 90 days move to a separate table or cold storage. The active table stays lean.

**Query speed** degrades as the table grows, even with indexes. Table partitioning by date is the right move here. Keep the last 3 months in the active partition, archive everything else.

```sql
CREATE TABLE notifications_2026_04 PARTITION OF notifications
FOR VALUES FROM ('2026-04-01') TO ('2026-05-01');
```

**Write bottlenecks** show up with broadcasts—if all 50 million students get the same notification, inserting 50 million rows individually is too slow. The better approach is storing one broadcast row with a recipient list and expanding it on read.

**Unread count** can also become a bottleneck under heavy concurrent updates. The fix is eventual consistency—update the count asynchronously via a queue rather than inline on every mark-as-read.

---

## 3. Query Optimization

### The Inefficient Query

```sql
SELECT * FROM notifications 
WHERE studentID = X AND isRead = false 
ORDER BY createdAt DESC;
```

A few things wrong with this.

`SELECT *` pulls everything, including the `metadata` JSONB column which can be bulky. We almost never need all of that. More importantly, there's no index supporting this pattern, so the database has to do a full table scan, filter by student ID, then sort the results afterward. With millions of rows, that's genuinely slow.

`isRead = false` makes things worse—even if `studentID` were indexed, the database still has to manually filter after the index lookup.

### Optimized Version

```sql
SELECT id, studentId, type, message, isRead, priority, createdAt
FROM notifications
WHERE studentId = $1 
  AND isRead = false
ORDER BY createdAt DESC
LIMIT 20 OFFSET 0;
```

With the index:

```sql
CREATE INDEX idx_studentid_isread_createdat 
ON notifications (studentId, isRead, createdAt DESC);
```

Now the database finds the right rows in the right order, and we're only pulling the columns we actually use. No extra sort, no unnecessary data transfer.

### Why We Don't Index Everything

If every column had an index, a single insert would trigger six or more index updates simultaneously. At thousands of inserts per second, that adds serious overhead. The approach is to index strategically—only what we filter on, only what we sort on. Everything else is dead weight on writes.

### Advanced Query Example

For the priority inbox:

```sql
SELECT id, studentId, type, message, priority, createdAt
FROM notifications
WHERE studentId = $1 
  AND isRead = false
ORDER BY priority DESC, createdAt DESC
LIMIT 10;
```

The `idx_studentid_priority_createdat` index does the heavy lifting here. High-priority notifications come back first, already ordered. No in-memory sorting needed.

---

## 4. Performance Improvements

There are three main performance problems the system has to deal with: the database getting hammered with repeated reads, responses feeling sluggish, and loading large result sets burning unnecessary memory.

### Caching

Instead of hitting the database every time someone opens their inbox, we cache the result in Redis after the first fetch. After pulling 20 notifications for a student, that result goes in the cache with a 1-minute TTL.

```
Key: notifications:student:1042:page:1
Value: [notification objects]
TTL: 60 seconds
```

The next time that student refreshes within 60 seconds, the response is instant. After 60 seconds it expires and fresh data gets fetched. In practice, this cuts database load by 70-80% on inbox reads.

The trade-off is that data can be up to a minute stale. That's acceptable here—a notification being slightly delayed in showing up is not a critical failure.

When a new notification arrives for that student, we invalidate their cache:
```
DEL notifications:student:1042:page:*
```

### Pagination

The GET endpoint returns 20 notifications by default, 50 at max. The client shows the first page, and if the user scrolls, it requests page 2, then 3. Loading all 5 million notifications at once is obviously not an option. A single query for 20 rows versus 1000 is not even a contest.

The client needs logic to handle pagination, but that's a small cost.

### Lazy Loading

Related to pagination but from the frontend side. Rather than waiting for all 20 results to load before rendering anything, the client loads the first 5, renders them, then fetches more as the user scrolls down. No database changes needed—just client-side logic to make the page feel faster than it actually is.

### Putting It Together

Realistically, all three work together:

1. **Cache** hot data in Redis
2. **Paginate** to keep response sizes manageable
3. **Lazy load** on the frontend for perceived speed

The database still handles cold queries (cache misses), but 80% of reads hit Redis instead. The system stays responsive under load.

---

## 5. System Design Fix: From Sync to Queue-Based

### The Problem with Synchronous Design

The original flow for sending a notification looks like this:

```
POST /api/v1/notifications
  ↓
Write to database (synchronous)
  ↓
Send WebSocket event (synchronous)
  ↓
Return 201 OK
```

The problem is everything is chained. If the WebSocket broadcast is slow—say 500ms because a connection is flaky—the HTTP request just hangs there waiting. Scale that to 100 students getting notified simultaneously and you're looking at real latency piling up.

Worse, if the database is temporarily unavailable, the notification is just lost. There's no retry, no fallback. It's gone.

### Queue-Based Redesign

Using a message queue—Kafka or RabbitMQ—changes the shape of this entirely:

```
POST /api/v1/notifications
  ↓
Publish event to Kafka (fast, atomic)
  ↓
Return 202 Accepted immediately
  ↓
[Async worker]
  ↓
Read event from Kafka
Write to database
Send WebSocket event
Handle failures
```

The API returns immediately. The actual work happens asynchronously. If the database slows down, the queue buffers events rather than dropping them. If a worker crashes mid-processing, another one picks up where it left off.

### Retry Logic

```javascript
async function processNotification(event) {
  let retries = 0;
  const maxRetries = 3;
  
  while (retries < maxRetries) {
    try {
      await database.insertNotification(event);
      await websocket.broadcast(event);
      return;
    } catch (error) {
      retries++;
      if (retries < maxRetries) {
        await sleep(Math.pow(2, retries) * 1000);
      }
    }
  }
  
  await dlq.push(event);
  logger.error(`Notification ${event.id} failed after retries`);
}
```

On failure, the worker retries with exponential backoff—1s, 2s, 4s. After three attempts, it gives up and pushes to the dead letter queue for manual review. Nothing gets silently dropped.

### Decoupling

What really matters here is that the producer (the API) doesn't care what the consumer (the worker) is doing or how long it takes. It publishes and moves on. Workers can be scaled independently. The API never blocks on them. If a worker goes down, the queue holds the events until it recovers.

### Idempotency

Because workers can crash and restart, the same event might get processed twice. Every operation needs to handle that gracefully—processing a notification twice should be identical to processing it once.

```javascript
const idempotencyKey = `notification:${event.notificationId}`;

const existing = await db.query(
  'SELECT id FROM notification_sends WHERE idempotencyKey = ?',
  [idempotencyKey]
);

if (existing) {
  return;
}

await database.insertNotification(event);
await db.query(
  'INSERT INTO notification_sends (idempotencyKey, processedAt) VALUES (?, ?)',
  [idempotencyKey, new Date()]
);
```

Track what's already been processed. If the same event comes through again, skip it.

---

## 6. Coding Approach

### Fetching and Processing Notifications

```javascript
app.get('/api/v1/notifications', async (req, res) => {
  const { studentId, page = 1, limit = 20 } = req.query;
  const offset = (page - 1) * limit;
  
  const cacheKey = `notifications:${studentId}:page:${page}`;
  let cached = await redis.get(cacheKey);
  if (cached) {
    return res.json(JSON.parse(cached));
  }
  
  const notifications = await db.query(
    `SELECT id, studentId, type, message, isRead, priority, createdAt
     FROM notifications
     WHERE studentId = ? AND isRead = false
     ORDER BY createdAt DESC
     LIMIT ? OFFSET ?`,
    [studentId, limit, offset]
  );
  
  await redis.setex(cacheKey, 60, JSON.stringify(notifications));
  
  res.json(notifications);
});
```

Check cache, miss means hit the database, store the result, return. Nothing fancy, but it works.

### Sorting for Priority Inbox

Priority is based on type weight combined with recency:
- Placement: 10
- Result: 5
- Event: 2

The priority gets computed and stored at insert time, not at query time:

```javascript
function calculatePriority(type) {
  const typeWeights = {
    'Placement': 10,
    'Result': 5,
    'Event': 2
  };
  return typeWeights[type] || 2;
}

app.post('/api/v1/notifications', async (req, res) => {
  const { studentId, type, message } = req.body;
  
  const priority = calculatePriority(type);
  
  const notification = await db.query(
    `INSERT INTO notifications (studentId, type, message, priority)
     VALUES (?, ?, ?, ?)
     RETURNING *`,
    [studentId, type, message, priority]
  );
  
  res.status(201).json(notification);
});
```

Fetching the top 10 then becomes a straightforward query:

```javascript
const top10 = await db.query(
  `SELECT id, studentId, type, message, priority, createdAt
   FROM notifications
   WHERE studentId = ? AND isRead = false
   ORDER BY priority DESC, createdAt DESC
   LIMIT 10`,
  [studentId]
);
```

The index on `(studentId, priority DESC, createdAt DESC)` makes this fast. No in-memory sorting, no heap structures needed in the application layer.

### Why This Approach Works

Priority is pre-computed, so there's nothing to recalculate on every read. The database handles sorting through the index, so we're not pulling all notifications into JavaScript just to sort them. Pagination and caching keep things manageable at scale. The queries themselves are simple—filter by studentId, isRead, sort by priority and date, done. No joins, no subqueries, nothing expensive.

The whole philosophy is: compute once, store, query efficiently. Don't try to be clever in the application layer when the database can handle it better.

---

## Summary

Each layer of the system has one clear job:

- **API layer** publishes events quickly and returns immediately
- **Queue** buffers work and decouples producers from consumers
- **Worker** handles processing with retries and idempotency
- **Database** stores efficiently with targeted indexes
- **Cache** serves hot data without hitting the database
- **Frontend** fetches incrementally and renders progressively

No over-engineering. Each design decision has a specific trade-off behind it, and the choices are made based on what the system actually needs to do.
