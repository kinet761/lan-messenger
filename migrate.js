// one-time database change for the admin dashboard, safe to run again
// BACK UP FIRST: mysqldump -u root -p --databases lantalk --result-file=backup.sql
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import mysql from "mysql2/promise";
import { hashCode } from "./codes.js";

const envFile = path.join(path.dirname(fileURLToPath(import.meta.url)), ".env");
try {
    process.loadEnvFile(envFile);
} catch { }

if (!process.env.ACCESS_CODE_SECRET) {
    process.env.ACCESS_CODE_SECRET = crypto.randomBytes(32).toString("hex");
    fs.appendFileSync(envFile, `\nACCESS_CODE_SECRET=${process.env.ACCESS_CODE_SECRET}\n`);
    console.log("Added ACCESS_CODE_SECRET to .env. Keep it: without it nobody can log in.");
}

// DB_ADMIN_USER is for servers where the app's own database user may not change tables
const db = await mysql.createConnection({
    host: process.env.DB_HOST || "localhost",
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_ADMIN_USER || process.env.DB_USER,
    password: process.env.DB_ADMIN_PASSWORD || process.env.DB_PASSWORD,
    database: process.env.DB_NAME
});

async function addColumn(table, column, definition) {
    const [found] = await db.query(`SHOW COLUMNS FROM \`${table}\` LIKE '${column}'`);
    if (found.length) return;
    await db.query(`ALTER TABLE \`${table}\` ADD COLUMN ${column} ${definition}`);
    console.log(`Added ${table}.${column}`);
}

await addColumn("USERS", "ACTIVE", "TINYINT(1) NOT NULL DEFAULT 1");
await addColumn("GROUPS", "ACTIVE", "TINYINT(1) NOT NULL DEFAULT 1");
await addColumn("MESSAGES", "EDITED_AT", "DATETIME NULL");
await addColumn("MESSAGES", "DELETED_AT", "DATETIME NULL");
await db.query("ALTER TABLE USERS MODIFY ACCESS_CODE VARCHAR(64) DEFAULT NULL");

// plain codes are at most 32 characters, hashed ones are 64
await db.beginTransaction();
const [users] = await db.query("SELECT ID, ACCESS_CODE FROM USERS WHERE CHAR_LENGTH(ACCESS_CODE) <= 32 FOR UPDATE");
for (const user of users) {
    await db.execute("UPDATE USERS SET ACCESS_CODE = ? WHERE ID = ?", [hashCode(user.ACCESS_CODE), user.ID]);
}
await db.commit();
console.log(`Hashed ${users.length} access code(s). Done.`);
await db.end();
