import express from "express";
import mysql from "mysql2/promise";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const port = Number(process.env.PORT || 3000);
const pool = mysql.createPool({
    host: process.env.DB_HOST || "localhost",
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || "root",
    password: process.env.DB_PASSWORD || "MYSQL112233",
    database: process.env.DB_NAME || "lantalk",
    waitForConnections: true,
    connectionLimit: 10
});

app.use(express.json({ limit: "20kb" }));
app.use(express.static(path.join(__dirname, "public")));

function getCookie(request, name) {
    const cookies = request.headers.cookie ? request.headers.cookie.split(";") : [];
    const cookie = cookies.find((item) => item.trim().startsWith(`${name}=`));
    return cookie ? decodeURIComponent(cookie.trim().slice(name.length + 1)) : null;
}

function setUserCookie(response, userId) {
    response.setHeader(
        "Set-Cookie",
        `lantalk_user=${encodeURIComponent(userId)}; Max-Age=31536000; Path=/; SameSite=Lax`
    );
}

function clearUserCookie(response) {
    response.setHeader("Set-Cookie", "lantalk_user=; Max-Age=0; Path=/; SameSite=Lax");
}

async function findUser(userId) {
    if (!/^\d+$/.test(String(userId || ""))) return null;
    const [rows] = await pool.execute(
        "SELECT ID, NAME, ROLE FROM USERS WHERE ID = ?",
        [Number(userId)]
    );
    return rows[0] || null;
}

async function requireUser(request, response, next) {
    try {
        const user = await findUser(getCookie(request, "lantalk_user"));
        if (!user) return response.status(401).json({ error: "Please log in." });
        request.user = user;
        next();
    } catch (error) {
        next(error);
    }
}

async function canAccessChat(userId, recipientType, recipientId) {
    if (recipientType === "USER") {
        const [rows] = await pool.execute(
            "SELECT ID FROM USERS WHERE ID = ? AND ID <> ?",
            [recipientId, userId]
        );
        return rows.length > 0;
    }
    if (recipientType === "GROUP") {
        const [rows] = await pool.execute(
            `SELECT G.ID
             FROM \`GROUPS\` G
             INNER JOIN USER_GROUPS UG ON UG.GROUP_ID = G.ID
             WHERE G.ID = ? AND UG.USER_ID = ?`,
            [recipientId, userId]
        );
        return rows.length > 0;
    }
    return false;
}

app.post("/api/login", async (request, response, next) => {
    try {
        const user = await findUser(request.body?.userId);
        if (!user) return response.status(401).json({ error: "That User ID was not found." });
        setUserCookie(response, user.ID);
        response.json({ user });
    } catch (error) {
        next(error);
    }
});

app.post("/api/logout", (request, response) => {
    clearUserCookie(response);
    response.json({ ok: true });
});

app.get("/api/bootstrap", requireUser, async (request, response, next) => {
    try {
        const [groups] = await pool.execute(
            `SELECT G.ID, G.NAME
             FROM \`GROUPS\` G
             INNER JOIN USER_GROUPS UG ON UG.GROUP_ID = G.ID
             WHERE UG.USER_ID = ?
             ORDER BY G.NAME`,
            [request.user.ID]
        );
        const [users] = await pool.execute(
            "SELECT ID, NAME, ROLE FROM USERS WHERE ID <> ? ORDER BY NAME",
            [request.user.ID]
        );
        response.json({ user: request.user, groups, users });
    } catch (error) {
        next(error);
    }
});

app.get("/api/messages", requireUser, async (request, response, next) => {
    try {
        const recipientType = String(request.query.recipientType || "").toUpperCase();
        const recipientId = Number(request.query.recipientId);
        if (!Number.isInteger(recipientId) || !(await canAccessChat(request.user.ID, recipientType, recipientId))) {
            return response.status(403).json({ error: "You cannot access this chat." });
        }

        const [messages] = await pool.execute(
            `SELECT M.ID, M.MESSAGE, M.SENT_BY, M.RECEIVED_BY, M.RECIPIENT_TYPE,
                    DATE_FORMAT(M.SENT_AT, '%Y-%m-%dT%H:%i:%s') AS SENT_AT,
                    U.NAME AS SENDER_NAME
             FROM MESSAGES M
             INNER JOIN USERS U ON U.ID = M.SENT_BY
             WHERE M.RECIPIENT_TYPE = ?
               AND ((M.RECIPIENT_TYPE = 'USER' AND
                     ((M.SENT_BY = ? AND M.RECEIVED_BY = ?) OR
                      (M.SENT_BY = ? AND M.RECEIVED_BY = ?)))
                    OR (M.RECIPIENT_TYPE = 'GROUP' AND M.RECEIVED_BY = ?))
             ORDER BY M.SENT_AT ASC, M.ID ASC`,
            [recipientType, request.user.ID, recipientId, recipientId, request.user.ID, recipientId]
        );
        response.json({ messages });
    } catch (error) {
        next(error);
    }
});

// Lightweight poll: returns only messages newer than `after` that belong to the
// current user's chats. Without `after` it just returns the current newest ID.
app.get("/api/activity", requireUser, async (request, response, next) => {
    try {
        const [[latest]] = await pool.execute("SELECT COALESCE(MAX(ID), 0) AS LATEST_ID FROM MESSAGES");
        const latestId = Number(latest.LATEST_ID);

        const after = Number(request.query.after);
        if (request.query.after === undefined || !Number.isInteger(after) || after < 0) {
            return response.json({ messages: [], latestId });
        }

        const [messages] = await pool.execute(
            `SELECT M.ID, M.SENT_BY, M.RECEIVED_BY, M.RECIPIENT_TYPE
             FROM MESSAGES M
             WHERE M.ID > ? AND M.ID <= ?
               AND ((M.RECIPIENT_TYPE = 'USER' AND (M.RECEIVED_BY = ? OR M.SENT_BY = ?))
                    OR (M.RECIPIENT_TYPE = 'GROUP' AND M.RECEIVED_BY IN
                        (SELECT UG.GROUP_ID FROM USER_GROUPS UG WHERE UG.USER_ID = ?)))
             ORDER BY M.ID ASC
             LIMIT 500`,
            [after, latestId, request.user.ID, request.user.ID, request.user.ID]
        );
        response.json({ messages, latestId });
    } catch (error) {
        next(error);
    }
});

app.post("/api/messages", requireUser, async (request, response, next) => {
    try {
        const recipientType = String(request.body?.recipientType || "").toUpperCase();
        const recipientId = Number(request.body?.recipientId);
        const message = String(request.body?.message || "").trim();
        if (!message || message.length > 1000) {
            return response.status(400).json({ error: "Message must be between 1 and 1000 characters." });
        }
        if (!Number.isInteger(recipientId) || !(await canAccessChat(request.user.ID, recipientType, recipientId))) {
            return response.status(403).json({ error: "You cannot send to this chat." });
        }

        const [result] = await pool.execute(
            "INSERT INTO MESSAGES (MESSAGE, SENT_BY, RECEIVED_BY, RECIPIENT_TYPE) VALUES (?, ?, ?, ?)",
            [message, request.user.ID, recipientId, recipientType]
        );
        response.status(201).json({ id: result.insertId });
    } catch (error) {
        next(error);
    }
});

app.post("/api/groups", requireUser, async (request, response, next) => {
    if (request.user.ROLE !== "ADMIN") return response.status(403).json({ error: "Admin access required." });
    const name = String(request.body?.name || "").trim();
    const requestedUserIds = Array.isArray(request.body?.userIds) ? request.body.userIds : [];
    if (!name || name.length > 50) return response.status(400).json({ error: "Group name must be between 1 and 50 characters." });

    const connection = await pool.getConnection();
    try {
        await connection.beginTransaction();
        const [groupResult] = await connection.execute("INSERT INTO `GROUPS` (NAME) VALUES (?)", [name]);
        const memberIds = [...new Set([request.user.ID, ...requestedUserIds.map(Number)])]
            .filter((id) => Number.isInteger(id) && id > 0);
        for (const memberId of memberIds) {
            await connection.execute(
                "INSERT INTO USER_GROUPS (USER_ID, GROUP_ID) SELECT ?, ? FROM USERS WHERE ID = ?",
                [memberId, groupResult.insertId, memberId]
            );
        }
        await connection.commit();
        response.status(201).json({ id: groupResult.insertId, name });
    } catch (error) {
        await connection.rollback();
        next(error);
    } finally {
        connection.release();
    }
});

app.use((error, request, response, next) => {
    console.error(error);
    response.status(500).json({ error: "The server could not complete that request." });
});

app.get("/{*splat}", (request, response) => {
    response.sendFile(path.join(__dirname, "public", "index.html"));
});

app.listen(port, () => {
    console.log(`LanTalk listening on http://localhost:${port}`);
});
