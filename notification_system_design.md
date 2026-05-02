# Notification System Design

## 1. API Design

The notification system needs to handle a few core operations: pulling notifications for a student, marking them as read, and the backend sending new ones out. I structured the endpoints around REST conventions since that's what works cleanly with Express.

### Endpoints

**GET /api/v1/notifications**

This pulls notifications for a student. It supports pagination because dumping all 5 million notifications at once would be terrible.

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

Status codes: 200 for success, 401 if token missing/invalid, 400 for bad params.

**PATCH /api/v1/notifications/{notificationId}**

Mark a single notification as read. Simple payload:

```json
{
  "isRead": true
}
```

Returns 204 if successful, 404 if the notification doesn't exist for that student.

**POST /api/v1/notifications**

Backend sends a notification. This gets called when something happens (placement result, event announcement, etc).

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

The backend validates the token before processing anything. If it's missing or expired, we return 401.

### Real-Time Delivery: WebSocket vs Polling

I'm using **WebSocket** here, even though polling would be simpler to implement. Here's why:

With polling, every 5-10 seconds the client asks "do I have new notifications?" That's hundreds of requests per user per day hitting the database. With thousands of concurrent users, that's millions of unnecessary queries.

WebSocket keeps a persistent connection open. The server pushes notifications the moment they arrive. The client gets them instantly without asking. It uses less bandwidth and fewer database calls overall.

For the WebSocket connection:

```
wss://domain/api/v1/ws?token=<access_token>&studentId=1042
```

Once connected, the server sends events like:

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

If the connection drops, the client can fall back to REST polling temporarily or reconnect. But for always-on delivery, WebSocket is the right call.

---

## 2. Database Design

I'm choosing PostgreSQL. It handles the volume well, has solid indexing capabilities, and transactions matter here (we can't have partially-saved notifications).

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

The `priority` column stores the computed weight (10 for Placement, 5 for Result, 2 for Event). Storing it in the table instead of computing it every query saves time.

The `metadata` JSONB field holds extra data like company ID, without forcing the schema to change. PostgreSQL indexes JSONB efficiently, so queries on it don't slow down.

**users** (minimal schema, mostly for tracking state)

```sql
CREATE TABLE users (
  id VARCHAR(50) PRIMARY KEY,
  email VARCHAR(100) NOT NULL UNIQUE,
  unreadCount INT DEFAULT 0,
  lastSeenAt TIMESTAMP,
  createdAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
```

The `unreadCount` is denormalized (stores the count explicitly) rather than computing `COUNT(*)` every time. It's a trade-off: it takes a bit more maintenance when marking notifications as read, but reads become instant.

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

Why these specific indexes?

The first one handles the most common query: "give me unread notifications for a student ordered by newest first." With three columns in the index, the database doesn't need to do extra work—it finds the rows and they're already sorted.

The second one is for the priority inbox (top 10 notifications). It lets the database pull high-priority items first without scanning everything.

The third one is for cleanup queries (deleting old notifications) and batch operations.

Why not index everything? Because every index slows down writes. When you insert a new notification, the database has to update all relevant indexes. With 5 million notifications already in the table, that's expensive. We index only what we actually query on.

### Scaling Considerations

At 50 million students and 5 million notifications, a single table works but gets tight. The real issues are:

**Storage**: 5 million rows, even lean ones, take up space. Solution: Archive notifications older than 90 days to a separate table or cold storage.

**Query speed**: As the table grows, even with indexes, things slow down. Solution: Partition by date. Keep the last 3 months in the active partition, archive older ones.

```sql
CREATE TABLE notifications_2026_04 PARTITION OF notifications
FOR VALUES FROM ('2026-04-01') TO ('2026-05-01');
```

**Write bottleneck**: If many students get the same notification (broadcast), inserting 50 million rows is slow. Solution: Store broadcasts differently—one row with a recipient list, then expand on read.

**Unread count accuracy**: If millions of students mark notifications as read simultaneously, updating `users.unreadCount` becomes a bottleneck. Solution: Use eventual consistency—update the count asynchronously via a queue.

---

## 3. Query Optimization

### The Inefficient Query

```sql
SELECT * FROM notifications 
WHERE studentID = X AND isRead = false 
ORDER BY createdAt DESC;
```

Why is this slow?

First, `SELECT *` pulls every column including `metadata` JSONB, which is bulky. We rarely need all of that.

Second, there's no index for this pattern. The database has to scan the entire table, filter by student ID, then sort by creation date. With millions of rows, that's expensive.

Third, `isRead = false` without an index means even with indexed `studentID`, we still filter manually afterward.

### Optimized Version

```sql
SELECT id, studentId, type, message, isRead, priority, createdAt
FROM notifications
WHERE studentId = $1 
  AND isRead = false
ORDER BY createdAt DESC
LIMIT 20 OFFSET 0;
```

With this index:

```sql
CREATE INDEX idx_studentid_isread_createdat 
ON notifications (studentId, isRead, createdAt DESC);
```

Now the database finds rows matching (studentId, isRead) in order by creation date. No extra sorting, no fetching unnecessary columns.

### Why We Don't Index Everything

If I indexed every column, I'd have dozens of indexes. Each one takes memory and CPU to maintain. When you insert a notification:

1. Update the main table
2. Update idx_studentid_isread_createdat
3. Update idx_studentid_priority_createdat
4. Update idx_createdAt
5. Update idx_metadata_gin
... etc

That's 6 index updates for 1 insert. With thousands of inserts per second, that adds up to serious overhead. We index strategically—only the columns we actually filter or sort on.

### Advanced Query Example

For the priority inbox (top 10 most important):

```sql
SELECT id, studentId, type, message, priority, createdAt
FROM notifications
WHERE studentId = $1 
  AND isRead = false
ORDER BY priority DESC, createdAt DESC
LIMIT 10;
```

The index `idx_studentid_priority_createdat` lets the database grab high-priority notifications first, already sorted.

---

## 4. Performance Improvements

The system has three main performance problems: the database gets hammered with requests, responses feel slow, and processing large result sets wastes memory.

### Caching

Instead of querying the database every time someone opens their inbox, cache the result. After fetching 20 notifications for a student, store that in Redis with a 1-minute TTL.

```
Key: notifications:student:1042:page:1
Value: [notification objects]
TTL: 60 seconds
```

When the same student refreshes their inbox within 60 seconds, they get the cached result instantly. After 60 seconds, the cache expires and we fetch fresh data.

Trade-off: You might be showing slightly stale data for up to a minute. But in practice, that's acceptable for a notification system. It cuts database load by 70-80%.

When a new notification arrives for that student, invalidate their cache:
```
DEL notifications:student:1042:page:*
```

### Pagination

Never load all notifications at once. The GET endpoint returns 20 by default, up to 50 max. Client shows the first 20, and if the user scrolls down, it requests page 2, then page 3.

This keeps memory low and responses fast. A single query for 20 rows is orders of magnitude quicker than fetching 1000.

Trade-off: The client needs extra logic to handle pagination. But it's worth it—a 1000-row response is unusably slow anyway.

### Lazy Loading

Related to pagination but from the UI perspective. The frontend doesn't load all 20 notifications at once. It loads the first 5, renders them, then loads more in the background as the user scrolls. This makes the page feel snappier.

No database change needed, just client-side logic.

### Summing It Up

The realistic approach is combining all three:

1. **Cache** hot data in Redis (notifications the user just viewed)
2. **Paginate** to keep response sizes small
3. **Lazy load** on the frontend to make it feel faster

Database still handles cold queries (cache misses), but 80% of reads hit Redis. The system stays responsive.

---

## 5. System Design Fix: From Sync to Queue-Based

### The Problem with Synchronous Design

Imagine a notification comes in for a student. The current flow:

```
POST /api/v1/notifications
  ↓
Write to database (synchronous)
  ↓
Send WebSocket event (synchronous)
  ↓
Return 201 OK
```

If the WebSocket broadcast takes 500ms because the connection is slow, the HTTP request hangs for 500ms. If 100 students get a notification simultaneously, that's 50 seconds of waiting.

Worse: if the database is temporarily down, the entire system fails. There's no retry mechanism. The notification is lost.

### Queue-Based Redesign

Use a message queue (Kafka or RabbitMQ):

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

Now the API returns instantly. The actual processing happens asynchronously. If the database is slow, the queue buffers the events. If a worker crashes, another picks up where it left off.

### Retry Logic

When the async worker processes an event:

```javascript
async function processNotification(event) {
  let retries = 0;
  const maxRetries = 3;
  
  while (retries < maxRetries) {
    try {
      await database.insertNotification(event);
      await websocket.broadcast(event);
      return;  // Success
    } catch (error) {
      retries++;
      if (retries < maxRetries) {
        // Exponential backoff: 1s, 2s, 4s
        await sleep(Math.pow(2, retries) * 1000);
      }
    }
  }
  
  // Failed after 3 retries, send to dead letter queue
  await dlq.push(event);
  logger.error(`Notification ${event.id} failed after retries`);
}
```

If something fails, we retry with exponential backoff. After 3 failed attempts, we log it and move the event to a dead letter queue for manual investigation.

### Decoupling

The producer (API) doesn't care if the consumer (worker) is fast or slow. It just publishes and moves on. This decoupling is critical:

- You can scale workers independently from the API
- The API never blocks waiting for a worker
- If a worker is down, the queue buffers events until it recovers
- You can change the worker implementation without touching the API

### Idempotency

The same event might be processed twice if a worker crashes and restarts. So all operations must be idempotent: processing the same notification twice should have the same effect as processing it once.

```javascript
// Generate a stable key for this notification
const idempotencyKey = `notification:${event.notificationId}`;

// Check if already processed
const existing = await db.query(
  'SELECT id FROM notification_sends WHERE idempotencyKey = ?',
  [idempotencyKey]
);

if (existing) {
  return;  // Already processed, skip
}

// First time processing
await database.insertNotification(event);
await db.query(
  'INSERT INTO notification_sends (idempotencyKey, processedAt) VALUES (?, ?)',
  [idempotencyKey, new Date()]
);
```

Track what you've already processed. If it comes again, you're a no-op.

---

## 6. Coding Approach

### Fetching and Processing Notifications

When a student requests their inbox, the code does this:

```javascript
app.get('/api/v1/notifications', async (req, res) => {
  const { studentId, page = 1, limit = 20 } = req.query;
  const offset = (page - 1) * limit;
  
  // Check cache first
  const cacheKey = `notifications:${studentId}:page:${page}`;
  let cached = await redis.get(cacheKey);
  if (cached) {
    return res.json(JSON.parse(cached));
  }
  
  // Cache miss, query database
  const notifications = await db.query(
    `SELECT id, studentId, type, message, isRead, priority, createdAt
     FROM notifications
     WHERE studentId = ? AND isRead = false
     ORDER BY createdAt DESC
     LIMIT ? OFFSET ?`,
    [studentId, limit, offset]
  );
  
  // Cache result
  await redis.setex(cacheKey, 60, JSON.stringify(notifications));
  
  res.json(notifications);
});
```

It's straightforward: check cache, if empty query the database, store in cache, return.

### Sorting for Priority Inbox

The priority inbox shows the 10 most important unread notifications. The importance is calculated by a combination of type weight and recency.

Type weights (hardcoded based on business logic):
- Placement: 10
- Result: 5  
- Event: 2

When notifications are inserted, we compute the priority and store it:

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

Then, fetching top 10 is just a database query:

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

The database index on `(studentId, priority DESC, createdAt DESC)` makes this fast. No need for in-memory sorting or heap structures.

### Why This Approach Works

This is efficient because:

1. **Priority is pre-computed** - We don't recalculate it on every query. It's stored in the database and indexed.

2. **The database does the sorting** - We don't pull all notifications into JavaScript and sort them. The index on the database gives us the top 10 immediately.

3. **Pagination + caching handles scale** - With 5 million notifications, we don't load them all. We paginate (20 at a time) and cache common queries.

4. **The query is simple** - Just filter by studentId, isRead, sort by priority and date. The index covers all of it. No joins, no subqueries, no expensive operations.

For the vehicle maintenance scheduler that uses 0/1 knapsack, a similar approach applies: the scoring happens upfront (impact per mechanic-hour), then we select the best combination using the algorithm. The result gets cached, not recomputed on every request.

The whole philosophy is: compute once, store, query efficiently. Don't try to be clever in the application layer when the database is designed right.

---

## Summary

The system works because each layer has a specific job:

- **API layer** publishes events quickly, returns immediately
- **Queue** buffers work and decouples producers from consumers
- **Worker** processes reliably with retries and idempotency
- **Database** stores efficiently with the right indexes
- **Cache** keeps hot data fast
- **Frontend** fetches incrementally

No magic, no over-engineering. Just straightforward design with clear trade-offs.
