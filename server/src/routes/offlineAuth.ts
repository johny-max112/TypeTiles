import { Router, type Request, type Response } from "express";
import { databaseTransaction, getDatabase } from "../db.js";
import { generateToken, hashPassword, verifyPassword } from "../auth.js";
import { authMiddleware } from "../middleware.js";
import { clearSessionCookie, requireBrowserMutation, setSessionCookie } from "../cookieSecurity.js";
import { LoginLimiter, rejectThrottled } from "../loginLimiter.js";
import { sessionEvents } from "../sessionEvents.js";

const USERNAME_PATTERN = /^[a-z0-9_]{3,24}$/;
const AVATAR_IDS = new Set(["hani", "helen", "jacq", "kyla", "liscano"]);
const CUSTOM_AVATAR_PATTERN = /^data:image\/(?:png|jpeg|webp|gif);base64,[a-z0-9+/]+=*$/i;
const BACKGROUND_IDS = new Set(["blues", "volts", "office", "city"]);

type OfflineUserRecord = {
  id: number;
  username: string;
  display_name: string;
  avatar: string | null;
  background: string | null;
  tier: string;
  role: string;
  onboarding_status?: string | null;
};

type OfflineLoginRecord = OfflineUserRecord & {
  email: string | null;
  password_hash: string;
  is_banned: number;
  session_version: number;
};

function validPassword(value: unknown): value is string {
  return typeof value === "string" && value.length >= 6 && Buffer.byteLength(value, "utf8") <= 72;
}

function publicUser(user: OfflineUserRecord) {
  return {
    id: user.id,
    username: user.username,
    email: null,
    displayName: user.display_name,
    avatar: user.avatar,
    background: user.background,
    tier: user.tier,
    role: "student" as const,
    accountType: "offline" as const,
    ...(user.onboarding_status !== undefined ? { onboardingStatus: user.onboarding_status ?? null } : {}),
  };
}

export function createOfflineAuthRouter(limiter = new LoginLimiter()) {
  const router = Router();
  const dummyHash = hashPassword("TypeTiles-offline-nonexistent-account-timing-only");
  router.use(requireBrowserMutation);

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
    if (!validPassword(password)) {
      return res.status(400).json({ error: "Password must be at least 6 characters and at most 72 UTF-8 bytes." });
    }

    try {
      const passwordHash = await hashPassword(password);
      const user = await databaseTransaction(async (db) => {
        const existing = await db.get("SELECT id FROM users WHERE lower(username) = ?", username);
        if (existing) return null;

        const result = await db.run(
          "INSERT INTO users (username, email, password_hash, display_name, role, account_type) VALUES (?, NULL, ?, ?, 'student', 'offline')",
          username,
          passwordHash,
          displayName,
        );
        if (typeof result.lastID !== "number") throw new Error("Offline registration did not return a user ID.");
        await db.run("INSERT INTO user_stats (user_id) VALUES (?)", result.lastID);
        await db.run("INSERT INTO user_onboarding (user_id, status) VALUES (?, 'eligible')", result.lastID);
        return { id: result.lastID };
      });

      if (!user) return res.status(409).json({ error: "Username already taken." });
      return res.status(201).json({ message: "Local student account created.", verificationRequired: false });
    } catch (error) {
      console.error("Offline registration error:", error);
      return res.status(500).json({ error: "Unable to create the local account." });
    }
  });

  router.post("/login", async (req: Request, res: Response) => {
    res.set("Cache-Control", "no-store");
    const username = typeof req.body?.username === "string" ? req.body.username.trim().toLowerCase() : "";
    const password = req.body?.password;
    if (!USERNAME_PATTERN.test(username) || typeof password !== "string" || password.length === 0 || Buffer.byteLength(password, "utf8") > 72) {
      return res.status(400).json({ error: "Missing username or password." });
    }

    const attempt = limiter.reserve(req.ip || req.socket.remoteAddress || "unknown", username);
    if (attempt.retryAfter) return rejectThrottled(res, attempt.retryAfter);

    try {
      const user = await getDatabase().get<OfflineLoginRecord>(
        "SELECT id, username, email, password_hash, display_name, avatar, background, tier, role, is_banned, session_version FROM users WHERE username = ? AND account_type = 'offline'",
        username,
      );
      if (!user || !(await verifyPassword(password, user.password_hash)) || user.is_banned) {
        if (!user) await verifyPassword(password, await dummyHash);
        return res.status(401).json({ error: "Invalid username or password." });
      }

      const token = generateToken({
        userId: user.id,
        username: user.username,
        role: "student",
        sessionVersion: user.session_version,
        authMode: "offline-solo",
      });
      setSessionCookie(res, token);
      attempt.finish(true);
      return res.json({ user: publicUser(user) });
    } catch (error) {
      console.error("Offline login error:", error);
      return res.status(500).json({ error: "Unable to log in to the local account." });
    }
  });

  router.get("/me", authMiddleware, async (req: Request, res: Response) => {
    try {
      const db = getDatabase();
      const user = await db.get<OfflineUserRecord>(
        `SELECT u.id, u.username, u.display_name, u.avatar, u.background, u.tier, u.role,
          o.status AS onboarding_status
         FROM users u LEFT JOIN user_onboarding o ON o.user_id = u.id
         WHERE u.id = ? AND u.account_type = 'offline'`,
        req.user!.userId,
      );
      if (!user) return res.status(404).json({ error: "User not found." });
      const stats = await db.get("SELECT * FROM user_stats WHERE user_id = ?", user.id);
      return res.json({ user: publicUser(user), stats });
    } catch (error) {
      console.error("Offline user restoration error:", error);
      return res.status(500).json({ error: "Unable to restore the local session." });
    }
  });

  router.post("/logout", authMiddleware, async (req: Request, res: Response, next) => {
    try {
      await getDatabase().run("UPDATE users SET session_version = session_version + 1 WHERE id = ? AND account_type = 'offline'", req.user!.userId);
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
      console.error("Offline onboarding update error:", error);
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
      await getDatabase().run(`UPDATE users SET ${updates.join(", ")} WHERE id = ? AND account_type = 'offline'`, values);
      const user = await getDatabase().get<OfflineUserRecord>(
        "SELECT id, username, display_name, avatar, background, tier, role FROM users WHERE id = ? AND account_type = 'offline'",
        req.user!.userId,
      );
      return user ? res.json({ user: publicUser(user) }) : res.status(404).json({ error: "User not found." });
    } catch (error) {
      console.error("Offline profile update error:", error);
      return res.status(500).json({ error: "Unable to update the local profile." });
    }
  });

  return router;
}
