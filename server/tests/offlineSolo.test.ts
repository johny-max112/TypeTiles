import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import express from "express";
import sqlite3 from "sqlite3";
import { open } from "sqlite";
import { initializeDatabase, closeDatabase } from "../src/db.js";
import { hashPassword, verifyPassword } from "../src/auth.js";
import { validateApplicationMode } from "../src/appMode.js";
import { createOfflineAuthRouter } from "../src/routes/offlineAuth.js";
import matchesRoutes from "../src/routes/matches.js";
import leaderboardRoutes from "../src/routes/leaderboard.js";
import adminRoutes from "../src/routes/admin.js";
import { requireBrowserMutation } from "../src/cookieSecurity.js";
import { applicationModeMiddleware } from "../src/middleware.js";

test("Offline Solo requires explicit local SQLite configuration", () => {
  const saved = {
    mode: process.env.APP_MODE,
    provider: process.env.DATABASE_PROVIDER,
    path: process.env.DATABASE_PATH,
    offlineSecret: process.env.OFFLINE_JWT_SECRET,
    onlineSecret: process.env.JWT_SECRET,
  };
  try {
    process.env.APP_MODE = "offline-solo";
    process.env.DATABASE_PROVIDER = "sqlite";
    process.env.DATABASE_PATH = join(tmpdir(), "offline-mode-check.db");
    process.env.OFFLINE_JWT_SECRET = randomBytes(32).toString("hex");
    process.env.JWT_SECRET = randomBytes(32).toString("hex");
    assert.equal(validateApplicationMode(), "offline-solo");
    process.env.DATABASE_PROVIDER = "postgres";
    assert.throws(validateApplicationMode, /DATABASE_PROVIDER=sqlite/);
    process.env.DATABASE_PROVIDER = "sqlite";
    process.env.DATABASE_PATH = ":memory:";
    assert.throws(validateApplicationMode, /absolute file path/);
    process.env.DATABASE_PATH = join(tmpdir(), "offline-mode-check.db");
    process.env.OFFLINE_JWT_SECRET = process.env.JWT_SECRET;
    assert.throws(validateApplicationMode, /distinct from other application secrets/);
  } finally {
    for (const [key, value] of Object.entries({
      APP_MODE: saved.mode,
      DATABASE_PROVIDER: saved.provider,
      DATABASE_PATH: saved.path,
      OFFLINE_JWT_SECRET: saved.offlineSecret,
      JWT_SECRET: saved.onlineSecret,
    })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test("Offline Solo migrates SQLite user email safely and persists local solo results across restart", { timeout: 60_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "typetiles-offline-solo-"));
  const databasePath = join(directory, "offline.db");
  process.env.NODE_ENV = "test";
  process.env.APP_MODE = "offline-solo";
  process.env.DATABASE_PROVIDER = "sqlite";
  process.env.DATABASE_PATH = databasePath;
  process.env.JWT_SECRET = randomBytes(32).toString("hex");
  process.env.OFFLINE_JWT_SECRET = randomBytes(32).toString("hex");

  const legacy = await open({ filename: databasePath, driver: sqlite3.Database });
  await legacy.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      display_name TEXT NOT NULL,
      avatar TEXT,
      tier TEXT DEFAULT 'Volt',
      role TEXT DEFAULT 'player',
      is_banned INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      background TEXT,
      session_version INTEGER NOT NULL DEFAULT 0,
      email_verified INTEGER NOT NULL DEFAULT 1,
      email_verified_at INTEGER
    );
    CREATE TABLE matches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      mode TEXT NOT NULL,
      difficulty TEXT NOT NULL,
      round_time INTEGER DEFAULT 90,
      word_set TEXT NOT NULL,
      status TEXT DEFAULT 'active',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      ended_at DATETIME
    );
    CREATE TABLE match_participants (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      match_id INTEGER NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      score INTEGER DEFAULT 0,
      wpm INTEGER DEFAULT 0,
      accuracy REAL DEFAULT 0.0,
      position INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);
  const onlineHash = await hashPassword("online-password");
  await legacy.run(
    "INSERT INTO users (username,email,password_hash,display_name,role,email_verified,session_version) VALUES(?,?,?,?,?,1,4)",
    "online_student",
    "online@example.test",
    onlineHash,
    "Existing Student",
    "student",
  );
  await legacy.run("UPDATE sqlite_sequence SET seq = 40 WHERE name = 'users'");
  await legacy.run("INSERT INTO matches (mode,difficulty,word_set,status) VALUES ('LAN Match','Normal','Corporate','completed')");
  await legacy.run("INSERT INTO match_participants (match_id,user_id,score,wpm,accuracy) VALUES (1,1,55,20,90)");
  await legacy.close();

  const db = await initializeDatabase();
  const app = express();
  app.use(express.json());
  app.use("/api", requireBrowserMutation);
  app.use("/api", applicationModeMiddleware);
  app.use("/api/auth", createOfflineAuthRouter());
  app.use("/api", matchesRoutes);
  app.use("/api", leaderboardRoutes);
  app.use("/api/admin", adminRoutes);
  let server = createServer(app);

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Origin: "http://localhost:5173",
    "X-TypeTiles-Request": "1",
    "X-TypeTiles-App-Mode": "offline-solo",
  };
  let base = "";
  let cookie = "";
  try {
    const startServer = async () => {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const port = (server.address() as { port: number }).port;
      base = `http://127.0.0.1:${port}/api`;
    };
    await startServer();
    const mismatched = await fetch(`${base}/auth/register`, {
      method: "POST",
      headers: { ...headers, "X-TypeTiles-App-Mode": "online" },
      body: JSON.stringify({ username: "should_not_register", password: "local-password", displayName: "Wrong Mode" }),
    });
    assert.equal(mismatched.status, 409);
    const missingModeHeaders = { ...headers };
    delete missingModeHeaders["X-TypeTiles-App-Mode"];
    const missingMode = await fetch(`${base}/auth/register`, {
      method: "POST",
      headers: missingModeHeaders,
      body: JSON.stringify({ username: "should_not_register", password: "local-password", displayName: "Wrong Mode" }),
    });
    assert.equal(missingMode.status, 409);
    assert.equal(await db.get("SELECT id FROM users WHERE username = ?", "should_not_register"), undefined);

    const post = async (path: string, body: unknown, session = cookie) => fetch(`${base}${path}`, {
      method: "POST",
      headers: { ...headers, ...(session ? { Cookie: session } : {}) },
      body: JSON.stringify(body),
    });
    const get = async (path: string, session = cookie, requestedMode = "offline-solo") => fetch(`${base}${path}`, {
      headers: { ...headers, "X-TypeTiles-App-Mode": requestedMode, ...(session ? { Cookie: session } : {}) },
    });

    const violations = await db.all("PRAGMA foreign_key_check");
    assert.equal(violations.length, 0);
    const emailServiceTables = await db.all(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('email_verification_codes', 'email_verification_rate_limits', 'password_reset_codes', 'password_reset_rate_limits')",
    );
    assert.deepEqual(emailServiceTables, []);
    const migrated = await db.get("SELECT id, email, account_type, session_version, email_verified FROM users WHERE username = ?", "online_student");
    assert.deepEqual(migrated, { id: 1, email: "online@example.test", account_type: "online", session_version: 4, email_verified: 1 });
    assert.equal((await db.get("SELECT score FROM match_participants WHERE match_id = 1 AND user_id = 1")).score, 55);
    const emailColumn = (await db.all("PRAGMA table_info(users)")).find((column: { name: string }) => column.name === "email");
    assert.equal(emailColumn.notnull, 0);

    for (const [input, message] of [
      [{ username: "x", password: "valid-password", displayName: "Student" }, /Username must/],
      [{ username: "valid_name", password: "short", displayName: "Student" }, /Password must/],
      [{ username: "valid_name", password: "valid-password", displayName: "" }, /Display name must/],
    ] as const) {
      const response = await post("/auth/register", input, "");
      assert.equal(response.status, 400);
      assert.match((await response.json()).error, message);
    }

    const registration = await post("/auth/register", {
      username: "Local_Student",
      password: "local-password",
      displayName: "Local Student",
      role: "admin",
    }, "");
    assert.equal(registration.status, 201);
    assert.equal((await registration.json()).verificationRequired, false);
    const localUser = await db.get("SELECT * FROM users WHERE username = ?", "local_student");
    assert.equal(localUser.email, null);
    assert.equal(localUser.role, "student");
    assert.equal(localUser.account_type, "offline");
    assert.equal(localUser.email_verified, 0);
    assert.ok(localUser.id > 40, "the table rebuild preserves SQLite's non-reuse sequence");
    assert.notEqual(localUser.password_hash, "local-password");
    assert.equal(await verifyPassword("local-password", localUser.password_hash), true);
    assert.ok(await db.get("SELECT user_id FROM user_stats WHERE user_id = ?", localUser.id));
    assert.ok(await db.get("SELECT user_id FROM user_onboarding WHERE user_id = ?", localUser.id));
    assert.equal((await post("/auth/register", {
      username: "LOCAL_STUDENT",
      password: "local-password",
      displayName: "Duplicate",
    }, "")).status, 409);

    assert.equal((await post("/auth/login", { username: "online_student", password: "online-password" }, "")).status, 401);
    assert.equal((await post("/auth/login", { username: "unknown_student", password: "local-password" }, "")).status, 401);
    assert.equal((await post("/auth/login", { username: "local_student", password: "wrong-password" }, "")).status, 401);
    const login = await post("/auth/login", { username: "LOCAL_STUDENT", password: "local-password" }, "");
    assert.equal(login.status, 200);
    cookie = login.headers.get("set-cookie")!.split(";")[0];
    const restored = await (await get("/auth/me")).json();
    assert.equal(restored.user.id, localUser.id);
    assert.equal(restored.user.email, null);
    assert.equal(restored.user.role, "student");
    assert.equal(restored.user.accountType, "offline");
    assert.equal((await get("/teacher/students")).status, 403);
    assert.equal((await get("/admin/users")).status, 403);

    const matchResponse = await post("/matches", {
      mode: "Solo Practice",
      difficulty: "Normal",
      roundTime: 30,
      wordSet: "Corporate",
    });
    assert.equal(matchResponse.status, 201);
    const { matchId } = await matchResponse.json();
    const submit = await post(`/matches/${matchId}/submit`, {
      matchId,
      score: 240,
      wpm: 42,
      accuracy: 96.5,
      errorRate: 3.5,
      completedWords: 8,
      endReason: "time",
      remainingLives: 2,
    });
    assert.equal(submit.status, 200);
    let history = await (await get("/users/history")).json();
    assert.equal(history.history[0].score, 240);
    assert.equal(history.history[0].wpm, 42);
    assert.equal(history.history[0].accuracy, 96.5);
    assert.equal(history.history[0].completed_words, 8);
    const rank = await (await get("/users/me/rank")).json();
    assert.equal(rank.stats.games_played, 1);
    assert.equal(rank.stats.best_wpm, 42);

    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await closeDatabase();
    const reopened = await initializeDatabase();
    server = createServer(app);
    await startServer();
    assert.equal((await reopened.get("SELECT email FROM users WHERE id = ?", localUser.id)).email, null);
    assert.equal((await (await get("/auth/me")).json()).user.id, localUser.id);
    history = await (await get("/users/history")).json();
    assert.equal(history.history[0].score, 240);
    assert.equal(history.history[0].remaining_lives, 2);

    process.env.APP_MODE = "online";
    assert.equal((await get("/auth/me", cookie, "online")).status, 401);
    process.env.APP_MODE = "offline-solo";

    const loggedOut = await post("/auth/logout", {});
    assert.equal(loggedOut.status, 200);
    assert.equal((await get("/auth/me")).status, 401);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await closeDatabase();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Offline Solo fresh SQLite initialization is nullable-email and idempotent", async () => {
  const directory = await mkdtemp(join(tmpdir(), "typetiles-offline-fresh-"));
  const databasePath = join(directory, "fresh.db");
  process.env.APP_MODE = "offline-solo";
  process.env.DATABASE_PROVIDER = "sqlite";
  process.env.DATABASE_PATH = databasePath;
  process.env.JWT_SECRET = randomBytes(32).toString("hex");
  process.env.OFFLINE_JWT_SECRET = randomBytes(32).toString("hex");

  try {
    let db = await initializeDatabase();
    const email = (await db.all("PRAGMA table_info(users)"))
      .find((column: { name: string }) => column.name === "email");
    assert.equal(email.notnull, 0);
    assert.deepEqual(await db.all("PRAGMA foreign_key_check"), []);
    assert.deepEqual(await db.all(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('email_verification_codes', 'email_verification_rate_limits', 'password_reset_codes', 'password_reset_rate_limits')",
    ), []);

    await db.run(
      "INSERT INTO users (username,email,password_hash,display_name,role,account_type) VALUES ('fresh_student',NULL,'hash','Fresh Student','student','offline')",
    );
    const originalSchema = await db.get("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'");
    await closeDatabase();

    db = await initializeDatabase();
    assert.equal((await db.get("SELECT id,email FROM users WHERE username = 'fresh_student'")).email, null);
    assert.deepEqual(await db.all("PRAGMA foreign_key_check"), []);
    const restartedSchema = await db.get("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'");
    assert.equal(restartedSchema.sql, originalSchema.sql);
    await closeDatabase();

    db = await initializeDatabase();
    assert.equal((await db.get("SELECT username FROM users WHERE id = 1")).username, "fresh_student");
  } finally {
    await closeDatabase();
    await rm(directory, { recursive: true, force: true });
  }
});
