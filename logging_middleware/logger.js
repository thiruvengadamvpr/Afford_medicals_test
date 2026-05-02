const axios = require("axios");

let token = "";

function setToken(t) {
    token = t;
}

async function Log(stack, level, pkg, message) {
    try {
        await axios.post(
            "http://20.207.122.201/evaluation-service/logs",
            {
                stack,
                level,
                package: pkg,
                message
            },
            {
                headers: {
                    Authorization: `Bearer ${token}`,
                    "Content-Type": "application/json"
                }
            }
        );
    } catch (e) {}
}

module.exports = { Log, setToken };