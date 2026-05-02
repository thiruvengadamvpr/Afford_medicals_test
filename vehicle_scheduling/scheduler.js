const axios = require("axios");
const { Log } = require("../logging_middleware/logger");

async function runScheduler(token) {
    const headers = { Authorization: `Bearer ${token}` };

    const depotsRes = await axios.get(
        "http://20.207.122.201/evaluation-service/depots",
        { headers }
    );

    const vehiclesRes = await axios.get(
        "http://20.207.122.201/evaluation-service/vehicles",
        { headers }
    );

    const capacity = depotsRes.data.depots[0].MechanicHours;
    const items = vehiclesRes.data.vehicles;

    const n = items.length;
    const dp = Array(n + 1).fill().map(() => Array(capacity + 1).fill(0));

    for (let i = 1; i <= n; i++) {
        const t = items[i - 1].time;
        const s = items[i - 1].score;

        for (let w = 0; w <= capacity; w++) {
            if (t <= w) {
                dp[i][w] = Math.max(dp[i - 1][w], dp[i - 1][w - t] + s);
            } else {
                dp[i][w] = dp[i - 1][w];
            }
        }
    }

    await Log("backend", "info", "service", "scheduler complete");

    return dp[n][capacity];
}

module.exports = { runScheduler };