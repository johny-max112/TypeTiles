import { Router, type Request, type Response } from "express";
import { databaseTransaction, getDatabase } from "../db.js";
import { generateToken, hashPassword, normalizeRole, verifyPassword } from "../auth.js";
import { authMiddleware } from "../middleware.js";
import { clearSessionCookie, readSessionCookie, requireBrowserMutation, setSessionCookie } from "../cookieSecurity.js";
import { LoginLimiter, rejectThrottled } from "../loginLimiter.js";
import { sessionEvents } from "../sessionEvents.js";
import { classroomTickets } from "../classroomTickets.js";
import { bootstrapLanAdministrator } from "../lanBootstrap.js";

const USERNAME_PATTERN = /^[a-z0-9_]{3,24}$/;
const AVATAR_IDS = new Set(["hani", "helen", "jacq", "kyla", "liscano"]);
const CUSTOM_AVATAR_PATTERN = /^data:image\/(?:png|jpeg|webp|gif);base64,[a-z0-9+/]+=*$/i;
const BACKGROUND_IDS = new Set(["blues", "volts", "office", "city"]);

type LanUserRecord = {
  id: number;
  username: string;
  display_name: string;
  email?: string | null;
  password_hash?: string;
  avatar: string | null;
  background: string | null;
  tier: string;
  role: string;
  is_banned?: number;
  session_version?: number;
  onboarding_status?: string | null;
};

function publicUser(user: LanUserRecord) {
  return {
    id: user.id,
    username: user.username,
    email: null,
    displayName: user.display_name,
    avatar: user.avatar,
    background: user.background,
    tier: user.tier,
    role: normalizeRole(user.role),
    accountType: "lan" as const,
    ...(user.onboarding_status !== undefined ? { onboardingStatus: user.onboarding_status ?? null } : {}),
  };
}

export function createLanAuthRouter(limiter = new LoginLimiter()) {
  const router = Router();
  const dummyHash = hashPassword("TypeTiles-lan-nonexistent-account-timing-only");
  router.use(requireBrowserMutation);

  router.get("/bootstrap-status", async (_req: Request, res: Response) => {
    try {
      const setup = await getDatabase().get("SELECT id FROM lan_host_setup WHERE id = 1");
      return res.set("Cache-Control", "no-store").json({ complete: Boolean(setup) });
    } catch (error) {
      console.error("LAN bootstrap status error:", error);
      return res.status(500).json({ error: "Unable to check LAN Host setup." });
    }
  });

  router.post("/bootstrap-admin", async (req: Request, res: Response) => {
    const ip = req.ip?.replace(/^::ffff:/, "");
    if (ip !== "127.0.0.1" && ip !== "::1") {
      return res.status(403).json({ error: "Administrator bootstrap is available only on the LAN Host computer." });
    }
    const { username, password, confirmPassword } = req.body ?? {};
    if (typeof password !== "string" || password !== confirmPassword) {
      return res.status(400).json({ error: "Administrator passwords do not match." });
    }
    try {
      await bootstrapLanAdministrator(typeof username === "string" ? username : "", password);
      return res.status(201).json({ message: "LAN Administrator created. You can now sign in." });
    } catch (error) {
      const message = error instanceof Error ? error.message : "LAN Administrator setup failed.";
      const status = /already|exists|completed|marked complete/i.test(message) ? 409 : 400;
      return res.status(status).json({ error: message });
    }
  });

  router.post("/register", async (req: Request, res: Response) => {
    res.set("Cache-Control", "no-store");
    const body = req.body as Record<string, unknown> | null;
    const username = typeof body?.username === "string" ? body.username.trim().toLowerCase() : "";
    const displayName = typeof body?.displayName === "string" ? body.displayName.trim() : "";
    const password = body?.password;

    if (!USERNAME_PATTERN.test(username)) {
      return res.status(400).json({ error: "Username must be 3-24 characters using letters, numbers, or underscores." });
    }
    if (!displayName || displayName.length > 64) {
      return res.status(400).json({ error: "Display name must be between 1 and 64 characters." });
    }
    if (typeof password !== "string" || password.length < 6 || Buffer.byteLength(password, "utf8") > 72) {
      return res.status(400).json({ error: "Password must be at least 6 characters and at most 72 UTF-8 bytes." });
    }

    try {
      const passwordHash = await hashPassword(password);
      const user = await databaseTransaction(async (db) => {
        const existing = await db.get("SELECT id FROM users WHERE lower(username) = ?", username);
        if (existing) return null;
        const result = await db.run(
          `INSERT INTO users
           (username, email, password_hash, display_name, role, account_type, email_verified)
           VALUES (?, NULL, ?, ?, 'student', 'lan', 1)`,
          username,
          passwordHash,
          displayName,
        );
        if (typeof result.lastID !== "number") throw new Error("LAN registration did not return a user ID.");
        await db.run("INSERT INTO user_stats (user_id) VALUES (?)", result.lastID);
        await db.run("INSERT INTO user_onboarding (user_id, status) VALUES (?, 'eligible')", result.lastID);
        return result.lastID;
      });
      if (user === null) return res.status(409).json({ error: "Username already taken." });
      return res.status(201).json({ message: "LAN student account created.", verificationRequired: false });
    } catch (error) {
      console.error("LAN registration error:", error);
      return res.status(500).json({ error: "Unable to create the LAN account." });
    }
  });

  router.post("/login", async (req: Request, res: Response) => {
    res.set("Cache-Control", "no-store");
    const username = typeof req.body?.username === "string" ? req.body.username.trim().toLowerCase() : "";
    const password = req.body?.password;
    if (!USERNAME_PATTERN.test(username) || typeof password !== "string" || !password || Buffer.byteLength(password, "utf8") > 72) {
      return res.status(400).json({ error: "Missing username or password." });
    }
    const attempt = limiter.reserve(req.ip || req.socket.remoteAddress || "unknown", username);
    if (attempt.retryAfter) return rejectThrottled(res, attempt.retryAfter);

    try {
      const user = await getDatabase().get<LanUserRecord>(
        `SELECT id, username, email, password_hash, display_name, avatar, background, tier, role,
                is_banned, session_version
         FROM users WHERE username = ? AND account_type = 'lan'`,
        username,
      );
      if (!user || !(await verifyPassword(password, user.password_hash!)) || user.is_banned) {
        if (!user) await verifyPassword(password, await dummyHash);
        return res.status(401).json({ error: "Invalid username or password." });
      }

      const token = generateToken({
        userId: user.id,
        username: user.username,
        role: normalizeRole(user.role),
        sessionVersion: user.session_version,
        authMode: "lan-host",
      });
      setSessionCookie(res, token);
      attempt.finish(true);
      return res.json({ user: publicUser(user) });
    } catch (error) {
      console.error("LAN login error:", error);
      return res.status(500).json({ error: "Unable to log in to the LAN account." });
    }
  });

  router.post("/classroom-ticket", authMiddleware, (req: Request, res: Response) => {
    const origin = req.get("Origin");
    if (!origin) return res.status(403).json({ error: "A valid application origin is required." });
    const ticket = classroomTickets.issue(readSessionCookie(req)!, origin, req.user!.userId);
    if (!ticket) return res.status(429).set("Retry-After", "30").json({ error: "Classroom connections are busy. Please retry shortly." });
    return res.json({ ticket, expiresIn: 30 });
  });

  router.get("/me", authMiddleware, async (req: Request, res: Response) => {
    try {
      const user = await getDatabase().get<LanUserRecord>(
        `SELECT u.id, u.username, u.display_name, u.avatar, u.background, u.tier, u.role,
                o.status AS onboarding_status
         FROM users u LEFT JOIN user_onboarding o ON o.user_id = u.id
         WHERE u.id = ? AND u.account_type = 'lan'`,
        req.user!.userId,
      );
      if (!user) return res.status(404).json({ error: "User not found." });
      const stats = await getDatabase().get("SELECT * FROM user_stats WHERE user_id = ?", user.id);
      return res.json({ user: publicUser(user), stats });
    } catch (error) {
      console.error("LAN user restoration error:", error);
      return res.status(500).json({ error: "Unable to restore the LAN session." });
    }
  });

  router.post("/logout", authMiddleware, async (req: Request, res: Response, next) => {
    try {
      await getDatabase().run(
        "UPDATE users SET session_version = session_version + 1 WHERE id = ? AND account_type = 'lan'",
        req.user!.userId,
      );
      sessionEvents.emit("invalidate", req.user!.userId);
      clearSessionCookie(res);
      return res.json({ message: "Logged out." });
    } catch (error) {
      return next(error);
    }
  });

  router.patch("/me/onboarding", authMiddleware, async (req: Request, res: Response) => {
    const status = req.body?.status;
    if (status !== "completed" && status !== "skipped") {
      return res.status(400).json({ error: "Onboarding status must be completed or skipped." });
    }
    try {
      const result = await getDatabase().run(
        "UPDATE user_onboarding SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ?",
        status,
        req.user!.userId,
      );
      return res.json({ status: result.changes ? status : null });
    } catch (error) {
      console.error("LAN onboarding update error:", error);
      return res.status(500).json({ error: "Unable to save onboarding status." });
    }
  });

  router.put("/me/profile", authMiddleware, async (req: Request, res: Response) => {
    const displayName = typeof req.body?.displayName === "string" ? req.body.displayName.trim() : undefined;
    const avatar = req.body?.avatar;
    const background = req.body?.background;
    if (displayName !== undefined && (!displayName || displayName.length > 64)) {
      return res.status(400).json({ error: "Display name must be between 1 and 64 characters." });
    }
    if (avatar !== undefined && (typeof avatar !== "string" || (!AVATAR_IDS.has(avatar) && (!CUSTOM_AVATAR_PATTERN.test(avatar) || avatar.length > 2_000_000)))) {
      return res.status(400).json({ error: "Invalid avatar." });
    }
    if (background !== undefined && (typeof background !== "string" || !BACKGROUND_IDS.has(background))) {
      return res.status(400).json({ error: "Invalid background." });
    }
    if (displayName === undefined && avatar === undefined && background === undefined) {
      return res.status(400).json({ error: "No profile changes supplied." });
    }

    const updates: string[] = [];
    const values: (string | number)[] = [];
    if (displayName !== undefined) { updates.push("display_name = ?"); values.push(displayName); }
    if (avatar !== undefined) { updates.push("avatar = ?"); values.push(avatar); }
    if (background !== undefined) { updates.push("background = ?"); values.push(background); }
    updates.push("updated_at = CURRENT_TIMESTAMP");
    values.push(req.user!.userId);

    try {
      await getDatabase().run(`UPDATE users SET ${updates.join(", ")} WHERE id = ? AND account_type = 'lan'`, values);
      const user = await getDatabase().get<LanUserRecord>(
        "SELECT id, username, display_name, avatar, background, tier, role FROM users WHERE id = ? AND account_type = 'lan'",
        req.user!.userId,
      );
      return user ? res.json({ user: publicUser(user) }) : res.status(404).json({ error: "User not found." });
    } catch (error) {
      console.error("LAN profile update error:", error);
      return res.status(500).json({ error: "Unable to update the LAN profile." });
    }
  });

  return router;
}
