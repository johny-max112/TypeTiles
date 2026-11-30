import express from "express";
import cors from "cors";
import { createServer } from "http";
import "dotenv/config";
import { initializeDatabase, closeDatabase } from "./db.js";
import matchesRoutes from "./routes/matches.js";
import leaderboardRoutes from "./routes/leaderboard.js";
import adminRoutes from "./routes/admin.js";
import feedbackRoutes from "./routes/feedback.js";
import customDeckRoutes from "./routes/customDecks.js";
import { attachLanServer } from "./lan.js";
import { jwtSecret } from "./auth.js";
import { allowedOrigin, requireBrowserMutation, sessionCookieOptions } from "./cookieSecurity.js";
import { applicationModeMiddleware } from "./middleware.js";
import { getApplicationMode, validateApplicationMode } from "./appMode.js";
import { createOfflineAuthRouter } from "./routes/offlineAuth.js";
import { createLanAuthRouter } from "./routes/lanAuth.js";

const app = express();
const httpServer = createServer(app);
const appMode = getApplicationMode();
const lanServer = appMode === "offline-solo" ? null : attachLanServer(httpServer);
const PORT = Number(process.env.PORT || 3001);
// Set only trusted proxy addresses/hops for the actual deployment topology.
const proxy = process.env.TRUST_PROXY;
if (proxy) app.set("trust proxy", /^\d+$/.test(proxy) ? Number(proxy) : proxy.split(",").map(value => value.trim()));

// Middleware
app.use(cors({
  origin: (origin, callback) => {
    callback(null, !origin || allowedOrigin(origin));
  },
  credentials: true,
  allowedHeaders: ["Content-Type", "X-TypeTiles-Request", "X-TypeTiles-App-Mode"],
  exposedHeaders: ["Retry-After", "X-TypeTiles-App-Mode"],
}));
app.use(express.json({ limit: "3mb" }));
app.use("/api", requireBrowserMutation);
app.use("/api", applicationModeMiddleware);
app.use("/api", (req, res, next) => {
  res.set("X-TypeTiles-App-Mode", appMode);
  next();
});

// Health check
app.get("/health", (req, res) => {
  res.set("X-TypeTiles-App-Mode", appMode);
  res.json({ status: "ok", timestamp: new Date().toISOString() });
});

// Routes
if (appMode === "offline-solo") {
  app.use("/api/auth", createOfflineAuthRouter());
} else if (appMode === "lan-host") {
  app.use("/api/auth", createLanAuthRouter());
}
app.use("/api", matchesRoutes);
app.use("/api", leaderboardRoutes);
app.use("/api/admin", adminRoutes);
app.use("/api/feedback", feedbackRoutes);
app.use("/api", customDeckRoutes);

// Error handling
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  console.error("Error:", err);
  res.status(err.status || 500).json({
    error: err.message || "Internal server error",
  });
});

// Start server
async function start() {
  try {
    validateApplicationMode();
    jwtSecret();
    sessionCookieOptions();
    if (appMode === "online") {
      if (process.env.NODE_ENV === "production" && !process.env.CLIENT_URL) throw new Error("Production requires CLIENT_URL.");
      const { resetSecret } = await import("./passwordReset.js");
      const { verificationSecret } = await import("./emailVerification.js");
      resetSecret();
      verificationSecret();
      const { default: authRoutes } = await import("./routes/auth.js");
      app.use("/api/auth", authRoutes);
    }
    await initializeDatabase();
    console.log("✓ Database initialized");

    httpServer.listen(PORT, appMode === "online" ? "0.0.0.0" : "127.0.0.1", () => {
      console.log(`\n🎮 TypeTiles Server running on http://localhost:${PORT}`);
      console.log(`📍 API: http://localhost:${PORT}/api`);
      if (lanServer && appMode === "online") console.log(`📡 LAN WebSocket: ws://<HOST_IP>:${PORT}/ws`);
      if (appMode === "lan-host") console.log("📡 LAN WebSocket is proxied through the desktop frontend.");
      console.log(`🛡️  Admin: http://localhost:${PORT}/api/admin`);
      if (appMode === "online") console.log("\n💡 Tip: Make sure CLIENT_URL env matches your frontend URL\n");
    });
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (appMode !== "online") {
      const modeName = appMode === "lan-host" ? "LAN Host" : "Offline Solo";
      console.error(`${modeName} startup failed:`, error instanceof Error ? error.message : "Unknown startup error.");
    } else {
      console.error("Failed to start server. Check the environment; for PostgreSQL run npm run db:check.",
        code && /^[A-Z0-9_]+$/.test(code) ? `(${code})` : "");
    }
    process.exit(1);
  }
}

// Render sends SIGTERM during deployments; support local Ctrl+C as well.
let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log("\n⏸️  Shutting down...");
  if (lanServer) {
    for (const socket of lanServer.clients) socket.close(1001, "Server shutting down");
    await new Promise<void>((resolve) => lanServer.close(() => resolve()));
  }
  await new Promise<void>((resolve, reject) => {
    httpServer.close((error) => error ? reject(error) : resolve());
    if (appMode !== "online") httpServer.closeAllConnections();
  });
  await closeDatabase();
  process.exit(0);
}
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
process.on("message", (message) => {
  if (message && typeof message === "object" && (message as { type?: string }).type === "shutdown") {
    void shutdown();
  }
});

start();
