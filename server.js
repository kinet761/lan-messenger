import express from "express";
import mysql from "mysql2/promise";
import path from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";
import { hashCode, generateCode } from "./codes.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// read the .env file if there is one
try {
    process.loadEnvFile(path.join(__dirname, ".env"));
} catch { }

const port = Number(process.env.PORT || 3000);
const SESSION_COOKIE = "lantalk_session";
const SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60; // 30 days
const SESSION_SECRET = process.env.SESSION_SECRET;

if (!SESSION_SECRET || SESSION_SECRET.length < 32) {
    throw new Error("SESSION_SECRET is missing or too short. Add a long random value to .env.");
}

if (!process.env.ACCESS_CODE_SECRET || process.env.ACCESS_CODE_SECRET.length < 32) {
    throw new Error("ACCESS_CODE_SECRET is missing or too short. Run: npm run migrate");
}

// how long after sending a message its sender may still edit or delete it
const CHANGE_WINDOW = "INTERVAL 15 MINUTE";

const app = express();
const pool = mysql.createPool({
    host: process.env.DB_HOST || "localhost",
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    waitForConnections: true,
    connectionLimit: 10
});

// the "who can send in a group" feature needs this column, so say it clearly now instead of failing later
const [postColumn] = await pool.query("SHOW COLUMNS FROM USER_GROUPS LIKE 'CAN_POST'");
if (!postColumn.length) {
    throw new Error("Column USER_GROUPS.CAN_POST is missing. Run: ALTER TABLE USER_GROUPS ADD COLUMN CAN_POST TINYINT(1) NOT NULL DEFAULT 1;");
}

for (const [table, column] of [["USERS", "ACTIVE"], ["GROUPS", "ACTIVE"], ["MESSAGES", "EDITED_AT"], ["MESSAGES", "DELETED_AT"]]) {
    const [found] = await pool.query(`SHOW COLUMNS FROM \`${table}\` LIKE '${column}'`);
    if (!found.length) throw new Error(`Column ${table}.${column} is missing. Back up the database, then run: npm run migrate`);
}

app.use(express.json({ limit: "20kb" }));
app.use(express.static(path.join(__dirname, "public")));

function getCookie(request, name) {
    const cookies = request.headers.cookie ? request.headers.cookie.split(";") : [];
    const cookie = cookies.find((item) => item.trim().startsWith(`${name}=`));
    return cookie ? decodeURIComponent(cookie.trim().slice(name.length + 1)) : null;
}

// the cookie looks like userId.expiry.signature
// if someone edits any part of it the signature stops matching
function sign(value) {
    return crypto.createHmac("sha256", SESSION_SECRET).update(value).digest("hex");
}

function setSessionCookie(response, userId) {
    const payload = `${userId}.${Date.now() + SESSION_MAX_AGE_SECONDS * 1000}`;
    response.setHeader(
        "Set-Cookie",
        `${SESSION_COOKIE}=${payload}.${sign(payload)}; Max-Age=${SESSION_MAX_AGE_SECONDS}; Path=/; HttpOnly; SameSite=Lax`
    );
}

function clearSessionCookie(response) {
    response.setHeader("Set-Cookie", `${SESSION_COOKIE}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax`);
}

// gives back the user id, or null if the cookie is missing, edited or expired
function readSessionUserId(request) {
    const parts = String(getCookie(request, SESSION_COOKIE) || "").split(".");
    if (parts.length !== 3) return null;
    const [userId, expiresAt, signature] = parts;
    if (signature !== sign(`${userId}.${expiresAt}`)) return null;
    if (!/^\d+$/.test(userId) || Number(expiresAt) < Date.now()) return null;
    return Number(userId);
}

// code is compared as text on purpose, as a number "0" or "12abc" would match
async function findUserByCode(code) {
    const value = String(code ?? "").trim();
    if (!value || value.length > 32) return null;
    const [rows] = await pool.execute(
        "SELECT ID, NAME, ROLE FROM USERS WHERE ACCESS_CODE = ? AND ACTIVE = 1",
        [hashCode(value)]
    );
    return rows[0] || null;
}

async function requireUser(request, response, next) {
    try {
        const userId = readSessionUserId(request);
        let user = null;
        if (userId !== null) {
            const [rows] = await pool.execute(
                "SELECT ID, NAME, ROLE FROM USERS WHERE ID = ? AND ACTIVE = 1",
                [userId]
            );
            user = rows[0] || null;
        }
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
             WHERE G.ID = ? AND UG.USER_ID = ? AND G.ACTIVE = 1`,
            [recipientId, userId]
        );
        return rows.length > 0;
    }
    return false;
}

// gives back why this user may not send (or change a message) in a chat, or null if they may
async function sendBlockReason(user, recipientType, recipientId) {
    if (recipientType === "USER") {
        const [rows] = await pool.execute("SELECT ACTIVE FROM USERS WHERE ID = ?", [recipientId]);
        return rows[0]?.ACTIVE ? null : "You are not allowed to send messages to a restricted user.";
    }
    // in a group only the people the admin allowed can send (admins can always send)
    if (user.ROLE === "ADMIN") return null;
    const [rows] = await pool.execute(
        "SELECT CAN_POST FROM USER_GROUPS WHERE GROUP_ID = ? AND USER_ID = ?",
        [recipientId, user.ID]
    );
    return rows[0]?.CAN_POST ? null : "You are not allowed to send messages in this group.";
}

app.post("/api/login", async (request, response, next) => {
    try {
        const user = await findUserByCode(request.body?.accessCode);
        if (!user) return response.status(401).json({ error: "That access code is not valid." });
        setSessionCookie(response, user.ID);
        response.json({ user });
    } catch (error) {
        next(error);
    }
});

app.post("/api/logout", (request, response) => {
    clearSessionCookie(response);
    response.json({ ok: true });
});

app.get("/api/bootstrap", requireUser, async (request, response, next) => {
    try {
        const [groups] = await pool.execute(
            `SELECT G.ID, G.NAME, UG.CAN_POST
             FROM \`GROUPS\` G
             INNER JOIN USER_GROUPS UG ON UG.GROUP_ID = G.ID
             WHERE UG.USER_ID = ? AND G.ACTIVE = 1
             ORDER BY G.NAME`,
            [request.user.ID]
        );
        const [users] = await pool.execute(
            `SELECT U.ID, U.NAME, U.ROLE, U.ACTIVE FROM USERS U
             WHERE U.ID <> ? AND (U.ACTIVE = 1 OR EXISTS
                 (SELECT 1 FROM MESSAGES M WHERE M.RECIPIENT_TYPE = 'USER'
                  AND ((M.SENT_BY = U.ID AND M.RECEIVED_BY = ?) OR (M.SENT_BY = ? AND M.RECEIVED_BY = U.ID))))
             ORDER BY U.NAME`,
            [request.user.ID, request.user.ID, request.user.ID]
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
            `SELECT M.ID, IF(M.DELETED_AT IS NULL, M.MESSAGE, '') AS MESSAGE, M.SENT_BY, M.RECEIVED_BY, M.RECIPIENT_TYPE,
                    M.EDITED_AT IS NOT NULL AS EDITED, M.DELETED_AT IS NOT NULL AS DELETED,
                    M.SENT_BY = ? AND M.DELETED_AT IS NULL AND M.SENT_AT > NOW() - ${CHANGE_WINDOW} AS CAN_CHANGE,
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
            [request.user.ID, recipientType, request.user.ID, recipientId, recipientId, request.user.ID, recipientId]
        );
        response.json({ messages });
    } catch (error) {
        next(error);
    }
});

// the browser hits this every few seconds to see if anything new came in
app.get("/api/activity", requireUser, async (request, response, next) => {
    try {
        const [[latest]] = await pool.execute("SELECT COALESCE(MAX(ID), 0) AS LATEST_ID FROM MESSAGES");
        const latestId = Number(latest.LATEST_ID);

        const after = Number(request.query.after);
        if (request.query.after === undefined || !Number.isInteger(after) || after < 0) {
            return response.json({ messages: [], latestId });
        }

        const [messages] = await pool.execute(
            `SELECT M.ID, M.SENT_BY, M.RECEIVED_BY, M.RECIPIENT_TYPE, IF(M.DELETED_AT IS NULL, LEFT(M.MESSAGE, 120), 'This message was deleted') AS PREVIEW
             FROM MESSAGES M
             WHERE M.ID > ? AND M.ID <= ?
               AND ((M.RECIPIENT_TYPE = 'USER' AND (M.RECEIVED_BY = ? OR M.SENT_BY = ?))
                    OR (M.RECIPIENT_TYPE = 'GROUP' AND M.RECEIVED_BY IN
                        (SELECT UG.GROUP_ID FROM USER_GROUPS UG
                         INNER JOIN \`GROUPS\` G ON G.ID = UG.GROUP_ID AND G.ACTIVE = 1
                         WHERE UG.USER_ID = ?)))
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

        const blocked = await sendBlockReason(request.user, recipientType, recipientId);
        if (blocked) return response.status(403).json({ error: blocked });

        const [result] = await pool.execute(
            "INSERT INTO MESSAGES (MESSAGE, SENT_BY, RECEIVED_BY, RECIPIENT_TYPE) VALUES (?, ?, ?, ?)",
            [message, request.user.ID, recipientId, recipientType]
        );
        response.status(201).json({ id: result.insertId });
    } catch (error) {
        next(error);
    }
});

// editing and deleting: only your own message, only for 15 minutes, only while you can still send there
async function requireOwnRecentMessage(request, response, next) {
    try {
        const [rows] = await pool.execute(
            `SELECT RECIPIENT_TYPE, RECEIVED_BY FROM MESSAGES
             WHERE ID = ? AND SENT_BY = ? AND DELETED_AT IS NULL AND SENT_AT > NOW() - ${CHANGE_WINDOW}`,
            [Number(request.params.id) || 0, request.user.ID]
        );
        const message = rows[0];
        if (!message || !(await canAccessChat(request.user.ID, message.RECIPIENT_TYPE, message.RECEIVED_BY))) {
            return response.status(403).json({ error: "You can only change your own messages, within 15 minutes of sending." });
        }
        const blocked = await sendBlockReason(request.user, message.RECIPIENT_TYPE, message.RECEIVED_BY);
        if (blocked) return response.status(403).json({ error: blocked });
        next();
    } catch (error) {
        next(error);
    }
}

app.patch("/api/messages/:id", requireUser, requireOwnRecentMessage, async (request, response, next) => {
    try {
        const message = String(request.body?.message || "").trim();
        if (!message || message.length > 1000) {
            return response.status(400).json({ error: "Message must be between 1 and 1000 characters." });
        }
        await pool.execute("UPDATE MESSAGES SET MESSAGE = ?, EDITED_AT = NOW() WHERE ID = ?", [message, Number(request.params.id)]);
        response.json({ ok: true });
    } catch (error) {
        next(error);
    }
});

// the row stays in the database, it is only marked as deleted
app.delete("/api/messages/:id", requireUser, requireOwnRecentMessage, async (request, response, next) => {
    try {
        await pool.execute("UPDATE MESSAGES SET DELETED_AT = NOW() WHERE ID = ?", [Number(request.params.id)]);
        response.json({ ok: true });
    } catch (error) {
        next(error);
    }
});

// only admins can make groups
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
                "INSERT INTO USER_GROUPS (USER_ID, GROUP_ID) SELECT ?, ? FROM USERS WHERE ID = ? AND ACTIVE = 1",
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

// anyone in the group can see who is in it (admins can too, even if they aren't a member)
app.get("/api/groups/:id/members", requireUser, async (request, response, next) => {
    try {
        const groupId = Number(request.params.id);
        const allowed = Number.isInteger(groupId)
            && (request.user.ROLE === "ADMIN" || await canAccessChat(request.user.ID, "GROUP", groupId));
        if (!allowed) return response.status(403).json({ error: "You cannot access this chat." });

        const [members] = await pool.execute(
            `SELECT U.ID, U.NAME, U.ROLE, U.ACTIVE, UG.CAN_POST
             FROM USERS U
             INNER JOIN USER_GROUPS UG ON UG.USER_ID = U.ID
             WHERE UG.GROUP_ID = ?
             ORDER BY U.NAME`,
            [groupId]
        );
        response.json({ members });
    } catch (error) {
        next(error);
    }
});

// admin adds someone to a group
app.post("/api/groups/:id/members", requireUser, async (request, response, next) => {
    try {
        if (request.user.ROLE !== "ADMIN") return response.status(403).json({ error: "Admin access required." });
        const groupId = Number(request.params.id);
        const userId = Number(request.body?.userId);
        if (!Number.isInteger(groupId) || !Number.isInteger(userId)) {
            return response.status(400).json({ error: "Invalid group or user." });
        }

        // the select only gives a row if both the user and the group exist,
        // and IGNORE skips it quietly if the user is already in the group
        const [result] = await pool.execute(
            "INSERT IGNORE INTO USER_GROUPS (USER_ID, GROUP_ID) SELECT U.ID, G.ID FROM USERS U, `GROUPS` G WHERE U.ID = ? AND U.ACTIVE = 1 AND G.ID = ?",
            [userId, groupId]
        );
        if (result.affectedRows === 0) {
            return response.status(404).json({ error: "Could not add that user. They may already be in the group." });
        }
        response.status(201).json({ ok: true });
    } catch (error) {
        next(error);
    }
});

// admin takes someone out of a group
app.delete("/api/groups/:id/members/:userId", requireUser, async (request, response, next) => {
    try {
        if (request.user.ROLE !== "ADMIN") return response.status(403).json({ error: "Admin access required." });
        const groupId = Number(request.params.id);
        const userId = Number(request.params.userId);
        if (!Number.isInteger(groupId) || !Number.isInteger(userId)) {
            return response.status(400).json({ error: "Invalid group or user." });
        }
        // an admin removing themselves would lock themselves out of the group
        if (userId === request.user.ID) {
            return response.status(400).json({ error: "You can't remove yourself from a group." });
        }

        const [result] = await pool.execute(
            "DELETE FROM USER_GROUPS WHERE GROUP_ID = ? AND USER_ID = ?",
            [groupId, userId]
        );
        if (result.affectedRows === 0) return response.status(404).json({ error: "That user is not in this group." });
        response.json({ ok: true });
    } catch (error) {
        next(error);
    }
});

// admin decides who is allowed to send messages in the group
app.patch("/api/groups/:id/members/:userId", requireUser, async (request, response, next) => {
    try {
        if (request.user.ROLE !== "ADMIN") return response.status(403).json({ error: "Admin access required." });
        const groupId = Number(request.params.id);
        const userId = Number(request.params.userId);
        if (!Number.isInteger(groupId) || !Number.isInteger(userId)) {
            return response.status(400).json({ error: "Invalid group or user." });
        }
        if (typeof request.body?.canPost !== "boolean") {
            return response.status(400).json({ error: "canPost must be true or false." });
        }

        const [result] = await pool.execute(
            "UPDATE USER_GROUPS SET CAN_POST = ? WHERE GROUP_ID = ? AND USER_ID = ?",
            [request.body.canPost ? 1 : 0, groupId, userId]
        );
        if (result.affectedRows === 0) return response.status(404).json({ error: "That user is not in this group." });
        response.json({ ok: true });
    } catch (error) {
        next(error);
    }
});

// ---- admin dashboard ----
// the role comes from the database on every request (requireUser), never from the browser
function requireAdmin(request, response, next) {
    if (request.user.ROLE !== "ADMIN") return response.status(403).json({ error: "Admin access required." });
    next();
}

// these files are outside public/ so only an admin can load them
app.get("/admin", requireUser, requireAdmin, (request, response) => {
    response.sendFile(path.join(__dirname, "admin", "admin.html"));
});
app.get("/admin.js", requireUser, requireAdmin, (request, response) => {
    response.sendFile(path.join(__dirname, "admin", "admin.js"));
});

const admin = express.Router();
app.use("/api/admin", requireUser, requireAdmin, admin);

const validName = (value) => {
    const name = String(value ?? "").trim();
    return name && name.length <= 50 ? name : null;
};

admin.get("/users", async (request, response) => {
    const [users] = await pool.query("SELECT ID, NAME, ROLE, ACTIVE FROM USERS ORDER BY NAME");
    response.json({ users });
});

admin.post("/users", async (request, response) => {
    const name = validName(request.body?.name);
    const role = request.body?.role;
    if (!name || !["ADMIN", "MEMBER"].includes(role)) {
        return response.status(400).json({ error: "Enter a name (up to 50 characters) and a role." });
    }
    const code = generateCode();
    await pool.execute("INSERT INTO USERS (NAME, ROLE, ACCESS_CODE) VALUES (?, ?, ?)", [name, role, hashCode(code)]);
    response.status(201).json({ code });
});

// rename, change role, or set active / restricted
admin.patch("/users/:id", async (request, response) => {
    const id = Number(request.params.id) || 0;
    const { name, role, active } = request.body ?? {};
    if ((name !== undefined && !validName(name))
        || (role !== undefined && !["ADMIN", "MEMBER"].includes(role))
        || (active !== undefined && typeof active !== "boolean")) {
        return response.status(400).json({ error: "Invalid name, role or status." });
    }

    const connection = await pool.getConnection();
    try {
        await connection.beginTransaction();
        // lock the admin rows, so two admins can't demote each other at the same moment
        const [admins] = await connection.query("SELECT ID FROM USERS WHERE ROLE = 'ADMIN' AND ACTIVE = 1 FOR UPDATE");
        const losesAdmin = role === "MEMBER" || active === false;
        if (losesAdmin && admins.length === 1 && admins[0].ID === id) {
            await connection.rollback();
            return response.status(400).json({ error: "This is the last active admin. Make someone else an admin first." });
        }
        const [result] = await connection.execute(
            "UPDATE USERS SET NAME = COALESCE(?, NAME), ROLE = COALESCE(?, ROLE), ACTIVE = COALESCE(?, ACTIVE) WHERE ID = ?",
            [name === undefined ? null : validName(name), role ?? null, active === undefined ? null : Number(active), id]
        );
        await connection.commit();
        if (!result.affectedRows) return response.status(404).json({ error: "User not found." });
        response.json({ ok: true });
    } catch (error) {
        await connection.rollback();
        throw error;
    } finally {
        connection.release();
    }
});

// new access code, shown to the admin once
admin.post("/users/:id/code", async (request, response) => {
    const code = generateCode();
    const [result] = await pool.execute("UPDATE USERS SET ACCESS_CODE = ? WHERE ID = ?", [hashCode(code), Number(request.params.id) || 0]);
    if (!result.affectedRows) return response.status(404).json({ error: "User not found." });
    response.json({ code });
});

admin.get("/groups", async (request, response) => {
    const [groups] = await pool.query(
        `SELECT G.ID, G.NAME, G.ACTIVE, COUNT(UG.USER_ID) AS MEMBERS
         FROM \`GROUPS\` G LEFT JOIN USER_GROUPS UG ON UG.GROUP_ID = G.ID
         GROUP BY G.ID ORDER BY G.NAME`
    );
    response.json({ groups });
});

// rename, or set active / restricted (adding groups and members uses the /api/groups routes)
admin.patch("/groups/:id", async (request, response) => {
    const { name, active } = request.body ?? {};
    if ((name !== undefined && !validName(name)) || (active !== undefined && typeof active !== "boolean")) {
        return response.status(400).json({ error: "Invalid name or status." });
    }
    const [result] = await pool.execute(
        "UPDATE `GROUPS` SET NAME = COALESCE(?, NAME), ACTIVE = COALESCE(?, ACTIVE) WHERE ID = ?",
        [name === undefined ? null : validName(name), active === undefined ? null : Number(active), Number(request.params.id) || 0]
    );
    if (!result.affectedRows) return response.status(404).json({ error: "Group not found." });
    response.json({ ok: true });
});

// log the real error here, but don't show the details to the user
app.use((error, request, response, next) => {
    console.error(error);
    response.status(500).json({ error: "The server could not complete that request." });
});

// anything that isn't an api route or a file in public/ just gets the page
app.get("/{*splat}", (request, response) => {
    response.sendFile(path.join(__dirname, "public", "index.html"));
});

app.listen(port, () => {
    console.log(`LanTalk listening on http://localhost:${port}`);
});
