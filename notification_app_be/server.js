const express = require("express");
const axios = require("axios");
const { Log, setToken } = require("../logging_middleware/logger");
const { runScheduler } = require("../vehicle_scheduling/scheduler");

const app = express();
app.use(express.json());

let GLOBAL_TOKEN = "";

async function initAuth() {
    const res = await axios.post(
        "http://20.207.122.201/evaluation-service/auth",
        {
            email: "rr3969@srmist.edu.in",
            name: "Thiruvengadam",
            rollNo: "RA2311008020044",
            accessCode: "QkbpxH",
            clientID: "56c9569f-0212-4533-adfb-a3505d7e3840",
            clientSecret: "fGfjEKKuYuDjwPuH"
        }
    );

    GLOBAL_TOKEN = res.data.access_token;
    setToken(GLOBAL_TOKEN);

    console.log("Auth success");
}

app.get("/test", async (req, res) => {
    try {
        await Log("backend", "info", "route", "test route");

        const response = await axios.get(
            "http://20.207.122.201/evaluation-service/depots",
            {
                headers: {
                    Authorization: `Bearer ${GLOBAL_TOKEN}`
                }
            }
        );

        res.json(response.data);
    } catch (e) {
        await Log("backend", "error", "route", e.message);
        res.status(500).send(e.message);
    }
});

app.get("/schedule", async (req, res) => {
    try {
        await Log("backend", "info", "route", "schedule start");

        const result = await runScheduler(GLOBAL_TOKEN);

        res.json({ maxScore: result });
    } catch (e) {
        await Log("backend", "error", "route", e.message);
        res.status(500).send(e.message);
    }
});

app.get("/notifications", async (req, res) => {
    try {
        await Log("backend", "info", "route", "notifications fetch");

        const response = await axios.get(
            "http://20.207.122.201/evaluation-service/notifications",
            {
                headers: {
                    Authorization: `Bearer ${GLOBAL_TOKEN}`
                }
            }
        );

        const data = response.data.notifications || response.data;

        const priority = {
            placement: 3,
            result: 2,
            event: 1
        };

        data.sort((a, b) => {
            if ((priority[b.type] || 0) !== (priority[a.type] || 0)) {
                return (priority[b.type] || 0) - (priority[a.type] || 0);
            }
            return new Date(b.createdAt) - new Date(a.createdAt);
        });

        res.json(data.slice(0, 10));
    } catch (e) {
        await Log("backend", "error", "route", e.message);
        res.status(500).send(e.message);
    }
});

initAuth().then(() => {
    app.listen(3000, () => {
        console.log("Server running on port 3000");
    });
});