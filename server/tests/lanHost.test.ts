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
import { WebSocket } from "ws";
import { initializeDatabase, closeDatabase, getDatabase } from "../src/db.js";
import { requireBrowserMutation } from "../src/cookieSecurity.js";
import { applicationModeMiddleware } from "../src/middleware.js";
import { createLanAuthRouter } from "../src/routes/lanAuth.js";
import matchesRoutes from "../src/routes/matches.js";
import adminRoutes from "../src/routes/admin.js";
import customDeckRoutes from "../src/routes/customDecks.js";
import { attachLanServer } from "../src/lan.js";

test("LAN bootstrap is loopback-only, one-time, and provisions database-backed roles", { timeout: 60_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "typetiles-lan-host-"));
  const saved = saveEnvironment([
    "APP_MODE", "DATABASE_PROVIDER", "DATABASE_PATH", "LAN_JWT_SECRET", "OFFLINE_JWT_SECRET",
    "JWT_SECRET", "NODE_ENV", "CLIENT_URL", "CLIENT_ORIGINS", "TRUST_PROXY",
  ]);
  const databasePath = join(directory, "lan.db");
  Object.assign(process.env, {
    APP_MODE: "lan-host",
    DATABASE_PROVIDER: "sqlite",
    DATABASE_PATH: databasePath,
    LAN_JWT_SECRET: randomBytes(32).toString("hex"),
    OFFLINE_JWT_SECRET: randomBytes(32).toString("hex"),
    JWT_SECRET: randomBytes(32).toString("hex"),
    NODE_ENV: "test",
    CLIENT_URL: "http://127.0.0.1:4173",
    CLIENT_ORIGINS: "http://127.0.0.1:4174",
    TRUST_PROXY: "loopback",
  });

  const app = express();
  app.set("trust proxy", ["loopback"]);
  app.use(express.json());
  app.use("/api", requireBrowserMutation);
  app.use("/api", applicationModeMiddleware);
  app.use("/api", (_req, res, next) => {
    res.set("X-TypeTiles-App-Mode", "lan-host");
    next();
  });
  app.use("/api/auth", createLanAuthRouter());
  app.use("/api", matchesRoutes);
  app.use("/api", customDeckRoutes);
  app.use("/api/admin", adminRoutes);
  const server = createServer(app);
  const lanServer = attachLanServer(server);
  const sockets: WebSocket[] = [];

  const headers = {
    "Content-Type": "application/json",
    Origin: "http://127.0.0.1:4174",
    "X-TypeTiles-Request": "1",
    "X-TypeTiles-App-Mode": "lan-host",
  };
  let base = "";
  let adminCookie = "";
  let studentCookie = "";

  try {
    await initializeDatabase();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;

    const request = (path: string, method: string, body?: unknown, cookie?: string, extraHeaders: Record<string, string> = {}) =>
      fetch(`${base}${path}`, {
        method,
        headers: { ...headers, ...(cookie ? { Cookie: cookie } : {}), ...extraHeaders },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });

    assert.deepEqual(await (await request("/auth/bootstrap-status", "GET")).json(), { complete: false });
    const remoteBootstrap = await request(
      "/auth/bootstrap-admin",
      "POST",
      { username: "lan_admin", password: "LAN-Admin-Password-123", confirmPassword: "LAN-Admin-Password-123" },
      undefined,
      { "X-Forwarded-For": "192.0.2.10" },
    );
    assert.equal(remoteBootstrap.status, 403);

    const bootstrap = await request("/auth/bootstrap-admin", "POST", {
      username: "lan_admin",
      password: "LAN-Admin-Password-123",
      confirmPassword: "LAN-Admin-Password-123",
    });
    assert.equal(bootstrap.status, 201);
    assert.equal((await request("/auth/bootstrap-admin", "POST", {
      username: "other_admin",
      password: "LAN-Admin-Password-456",
      confirmPassword: "LAN-Admin-Password-456",
    })).status, 409);

    const adminLogin = await request("/auth/login", "POST", {
      username: "lan_admin",
      password: "LAN-Admin-Password-123",
    });
    assert.equal(adminLogin.status, 200);
    adminCookie = adminLogin.headers.get("set-cookie")!.split(";")[0];
    const registration = await request("/auth/register", "POST", {
      username: "lan_student",
      password: "student-password",
      displayName: "LAN Student",
      role: "admin",
    });
    assert.equal(registration.status, 201);
    const student = await getDatabase().get<{ id: number; role: string; account_type: string }>(
      "SELECT id, role, account_type FROM users WHERE username = ?",
      "lan_student",
    );
    assert.ok(student);
    assert.deepEqual(student, { id: student.id, role: "student", account_type: "lan" });

    const studentLogin = await request("/auth/login", "POST", {
      username: "lan_student",
      password: "student-password",
    });
    assert.equal(studentLogin.status, 200);
    studentCookie = studentLogin.headers.get("set-cookie")!.split(";")[0];
    assert.equal((await request("/admin/users", "GET", undefined, studentCookie)).status, 403);
    assert.equal((await request("/admin/users", "GET", undefined, adminCookie)).status, 200);
    assert.equal((await request("/custom-decks", "POST", {
      name: "Student Deck",
      practiceFormat: "word-phrase",
      entries: [{ answer: "not allowed" }],
    }, studentCookie)).status, 403);

    assert.equal((await request(`/admin/users/${student.id}/role`, "PUT", { role: "teacher" }, adminCookie)).status, 200);
    assert.equal((await (await request("/auth/me", "GET", undefined, studentCookie)).json()).user.role, "teacher");
    assert.equal((await request("/teacher/students", "GET", undefined, studentCookie)).status, 200);
    assert.equal((await request("/admin/users", "GET", undefined, studentCookie)).status, 403);
    const deck = await request("/custom-decks", "POST", {
      name: "LAN Lesson Deck",
      practiceFormat: "word-phrase",
      entries: [{ answer: "classroom" }, { prompt: "Please practice", answer: "diligently" }],
    }, studentCookie);
    assert.equal(deck.status, 201);
    const lanDeck = (await deck.json()).deck;
    assert.equal(lanDeck.teacher_user_id, student.id);

    const origin = "http://127.0.0.1:4173";
    const ticketResponse = await request(
      "/auth/classroom-ticket",
      "POST",
      {},
      studentCookie,
      { Origin: origin },
    );
    assert.equal(ticketResponse.status, 200);
    const { ticket } = await ticketResponse.json();
    const socket = new WebSocket(`ws://127.0.0.1:${(server.address() as { port: number }).port}/ws`, {
      headers: { Origin: origin, Cookie: studentCookie },
    });
    sockets.push(socket);
    const messages: Array<Record<string, any>> = [];
    socket.on("message", (raw) => messages.push(JSON.parse(raw.toString())));
    await once(socket, "open");
    const waitFor = async (type: string) => {
      for (let attempt = 0; attempt < 300; attempt++) {
        const index = messages.findIndex((message) => message.type === type);
        if (index >= 0) return messages.splice(index, 1)[0];
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(`Timed out waiting for LAN classroom message ${type}.`);
    };
    socket.send(JSON.stringify({
      type: "create_room",
      ticket,
      wordSet: "General",
      roundTime: 30,
      customDeckId: lanDeck.id,
    }));
    assert.match((await waitFor("room_created")).roomCode, /^[A-Z0-9]{4}$/);
    const roomState = await waitFor("room_state");
    assert.equal(roomState.matchConfig.customDeckId, lanDeck.id);
    assert.equal(roomState.matchConfig.customDeckName, "LAN Lesson Deck");
    const match = await getDatabase().get<{ custom_deck_id: number }>(
      "SELECT custom_deck_id FROM matches WHERE owner_user_id = ?",
      student.id,
    );
    assert.equal(match?.custom_deck_id, lanDeck.id);

    assert.equal((await request(`/admin/users/${student.id}/role`, "PUT", { role: "student" }, adminCookie)).status, 200);
    assert.equal((await (await request("/auth/me", "GET", undefined, studentCookie)).json()).user.role, "student");
    socket.send(JSON.stringify({ type: "start_game" }));
    assert.match((await waitFor("error")).message, /Only the host can start the game/);
    const admin = await getDatabase().get<{ id: number }>("SELECT id FROM users WHERE username = ?", "lan_admin");
    assert.equal((await request(`/admin/users/${admin.id}/role`, "PUT", { role: "student" }, adminCookie)).status, 403);
    assert.equal((await request(`/admin/users/${admin.id}/ban`, "POST", {}, adminCookie)).status, 403);
  } finally {
    for (const socket of sockets) socket.terminate();
    for (const socket of lanServer.clients) socket.terminate();
    await new Promise<void>((resolve) => lanServer.close(() => resolve()));
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await closeDatabase();
    restoreEnvironment(saved);
    await rm(directory, { recursive: true, force: true });
  }
});

test("LAN mode rejects another mode's SQLite database before changing its schema", async () => {
  const directory = await mkdtemp(join(tmpdir(), "typetiles-scope-"));
  const saved = saveEnvironment([
    "APP_MODE", "DATABASE_PROVIDER", "DATABASE_PATH", "LAN_JWT_SECRET", "OFFLINE_JWT_SECRET", "JWT_SECRET",
  ]);
  const databasePath = join(directory, "offline.db");
  Object.assign(process.env, {
    DATABASE_PROVIDER: "sqlite",
    DATABASE_PATH: databasePath,
    OFFLINE_JWT_SECRET: randomBytes(32).toString("hex"),
    LAN_JWT_SECRET: randomBytes(32).toString("hex"),
    JWT_SECRET: randomBytes(32).toString("hex"),
  });

  try {
    process.env.APP_MODE = "offline-solo";
    await initializeDatabase();
    const originalSchema = await getDatabase().get<{ sql: string }>(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='users'",
    );
    await closeDatabase();

    process.env.APP_MODE = "lan-host";
    await assert.rejects(initializeDatabase(), /belongs to offline-solo/);
    const database = await open({ filename: databasePath, driver: sqlite3.Database });
    try {
      const currentSchema = await database.get<{ sql: string }>(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='users'",
      );
      assert.equal(currentSchema.sql, originalSchema.sql);
      assert.deepEqual(await database.all("PRAGMA foreign_key_check"), []);
    } finally {
      await database.close();
    }
  } finally {
    await closeDatabase();
    restoreEnvironment(saved);
    await rm(directory, { recursive: true, force: true });
  }
});

function saveEnvironment(keys: string[]): Record<string, string | undefined> {
  return Object.fromEntries(keys.map((key) => [key, process.env[key]]));
}

function restoreEnvironment(saved: Record<string, string | undefined>) {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}
