import { Router, Request, Response } from "express";
import { getDatabase, getDatabaseProvider } from "../db.js";
import { verifyPassword, generateToken, normalizeRole, hashPassword } from "../auth.js";
import { authMiddleware } from "../middleware.js";
import { createPasswordResetRouter } from "./passwordReset.js";
import { EmailVerificationService, RegistrationError } from "../emailVerification.js";
import { createEmailVerificationRouter } from "./emailVerification.js";
import { clearSessionCookie, readSessionCookie, requireBrowserMutation, setSessionCookie } from "../cookieSecurity.js";
import { LoginLimiter, rejectThrottled } from "../loginLimiter.js";
import { sessionEvents } from "../sessionEvents.js";
import { classroomTickets } from "../classroomTickets.js";

export function createAuthRouter(verification = new EmailVerificationService(), limiter = new LoginLimiter()) {
const router = Router();
const dummyHash = hashPassword("TypeTiles-nonexistent-account-timing-only");
router.use(requireBrowserMutation);
router.use(createPasswordResetRouter());
router.use(createEmailVerificationRouter(verification));

interface RegisterBody {
  username: string;
  email: string;
  password: string;
  displayName: string;
  role?: "student" | "teacher";
}

interface LoginBody {
  username: string;
  password: string;
}

interface ProfileUpdateBody {
  displayName?: string;
  avatar?: string;
  background?: string;
}

const AVATAR_IDS = new Set(["hani", "helen", "jacq", "kyla", "liscano"]);
const CUSTOM_AVATAR_PATTERN = /^data:image\/(?:png|jpeg|webp|gif);base64,[a-z0-9+/]+=*$/i;
const BACKGROUND_IDS = new Set(["blues", "volts", "office", "city"]);

// Register: pending account only; verification never creates a session.
router.post("/register", async (req: Request<{}, {}, RegisterBody>, res: Response) => {
  res.set("Cache-Control", "no-store");
  try {
    await verification.register(req.body, req.ip || "unknown");
    return res.status(201).json({ message: "Account created. Verify your email before logging in.", verificationRequired: true });
  } catch (error) {
    if (error instanceof RegistrationError) return res.status(error.status).json({ error: error.message });
    console.warn("Registration could not be completed.");
    return res.status(503).json({ error: "Registration is temporarily unavailable." });
  }
});

// Login
router.post("/login", async (req: Request<{}, {}, LoginBody>, res: Response) => {
  res.set("Cache-Control", "no-store");
  let attempt: ReturnType<LoginLimiter["reserve"]> | undefined;
  try {
    const { username, password } = req.body ?? {};

    if (typeof username !== "string" || typeof password !== "string" || !username || !password || username.length > 256 || Buffer.byteLength(password, "utf8") > 72) {
      return res.status(400).json({ error: "Missing username or password" });
    }

    attempt = limiter.reserve(req.ip || req.socket.remoteAddress || "unknown", username);
    if (attempt.retryAfter) return rejectThrottled(res, attempt.retryAfter);
    const db = getDatabase();
    const accountTypeFilter = getDatabaseProvider() === "sqlite" ? " AND account_type = 'online'" : "";

    const user = await db.get(
      `SELECT id, username, email, password_hash, display_name, avatar, background, tier, role, is_banned, session_version, email_verified FROM users WHERE username = ?${accountTypeFilter}`,
      [username]
    );

    if (!user) {
      await verifyPassword(password, await dummyHash);
      return res.status(401).json({ error: "Invalid username or password" });
    }

    const passwordValid = await verifyPassword(password, user.password_hash);

    if (!passwordValid) {
      return res.status(401).json({ error: "Invalid username or password" });
    }

    if (user.is_banned) return res.status(401).json({ error: "Invalid username or password" });

    if (user.email_verified !== 1) {
      return res.status(403).json({ error: "Verify your email before logging in.", code: "EMAIL_VERIFICATION_REQUIRED" });
    }

    const token = generateToken({
      userId: user.id,
      username: user.username,
      role: normalizeRole(user.role),
      sessionVersion: user.session_version,
    });

    setSessionCookie(res, token);
    attempt.finish(true);
    res.json({
      user: {
        id: user.id,
        username: user.username,
        email: user.email,
        displayName: user.display_name,
        avatar: user.avatar,
        background: user.background,
        tier: user.tier,
        role: normalizeRole(user.role),
      },
    });
  } catch (error) {
    console.error("Login error:", error);
    res.status(500).json({ error: "Internal server error" });
  }
});

// One-use socket credential; the JWT stays in its HttpOnly cookie.
router.post("/classroom-ticket", authMiddleware, (req: Request, res: Response) => {
  const ticket = classroomTickets.issue(readSessionCookie(req)!, req.get("Origin")!, req.user!.userId);
  if (!ticket) return res.status(429).set("Retry-After", "30").json({ error: "Classroom connections are busy. Please retry shortly." });
  res.json({ ticket, expiresIn: 30 });
});

// Logout is intentionally global: revoke every previously issued session for this user.
router.post("/logout", authMiddleware, async (req: Request, res: Response, next) => {
  try {
    await getDatabase().run("UPDATE users SET session_version = session_version + 1 WHERE id = ?", [req.user!.userId]);
    sessionEvents.emit("invalidate", req.user!.userId);
    clearSessionCookie(res);
    res.json({ message: "Logged out on all devices." });
  } catch (error) { next(error); }
});

// Get current user
router.get("/me", authMiddleware, async (req: Request, res: Response) => {
  try {
    const db = getDatabase();
    const user = await db.get(
      `SELECT u.id, u.username, u.email, u.display_name, u.avatar, u.background, u.tier, u.role,
        o.status AS onboarding_status
       FROM users u LEFT JOIN user_onboarding o ON o.user_id = u.id WHERE u.id = ?`,
      [req.user!.userId]
    );

    if (!user) {
      return res.status(404).json({ error: "User not found" });
    }

    const stats = await db.get(`SELECT * FROM user_stats WHERE user_id = ?`, [user.id]);

    res.json({
      user: {
        id: user.id,
        username: user.username,
        email: user.email,
        displayName: user.display_name,
        avatar: user.avatar,
        background: user.background,
        tier: user.tier,
        role: normalizeRole(user.role),
        onboardingStatus: user.onboarding_status ?? null,
      },
      stats,
    });
  } catch (error) {
    console.error("Get user error:", error);
    res.status(500).json({ error: "Internal server error" });
  }
});

router.patch("/me/onboarding", authMiddleware, async (req: Request, res: Response) => {
  const status = req.body?.status;
  if (status !== "completed" && status !== "skipped") {
    return res.status(400).json({ error: "Onboarding status must be completed or skipped." });
  }

  try {
    const db = getDatabase();
    const existing = await db.get<{ user_id: number }>(
      "SELECT user_id FROM user_onboarding WHERE user_id = ?",
      [req.user!.userId],
    );
    if (!existing) return res.json({ status: null });

    await db.run(
      "UPDATE user_onboarding SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ?",
      status,
      req.user!.userId,
    );
    res.json({ status });
  } catch (error) {
    console.error("Update onboarding status error:", error);
    res.status(500).json({ error: "Unable to save onboarding status." });
  }
});

router.put("/me/profile", authMiddleware, async (req: Request<{}, {}, ProfileUpdateBody>, res: Response) => {
  try {
    const displayName = req.body.displayName?.trim();
    const avatar = req.body.avatar;
    const background = req.body.background;
    if (displayName !== undefined && !displayName) {
      return res.status(400).json({ error: "Display name is required" });
    }

    if (avatar !== undefined && (!AVATAR_IDS.has(avatar) && (!CUSTOM_AVATAR_PATTERN.test(avatar) || avatar.length > 2_000_000))) {
      return res.status(400).json({ error: "Invalid avatar" });
    }

    if (background !== undefined && !BACKGROUND_IDS.has(background)) {
      return res.status(400).json({ error: "Invalid background" });
    }

    if (displayName === undefined && avatar === undefined && background === undefined) {
      return res.status(400).json({ error: "No profile changes supplied" });
    }

    const db = getDatabase();
    const updates: string[] = [];
    const values: (string | number)[] = [];
    if (displayName !== undefined) {
      updates.push("display_name = ?");
      values.push(displayName);
    }
    if (avatar !== undefined) {
      updates.push("avatar = ?");
      values.push(avatar);
    }
    if (background !== undefined) {
      updates.push("background = ?");
      values.push(background);
    }
    updates.push("updated_at = CURRENT_TIMESTAMP");
    values.push(req.user!.userId);
    await db.run(`UPDATE users SET ${updates.join(", ")} WHERE id = ?`, values);

    const user = await db.get(
      "SELECT id, username, email, display_name, avatar, background, tier, role FROM users WHERE id = ?",
      [req.user!.userId],
    );

    res.json({
      user: {
        id: user.id,
        username: user.username,
        email: user.email,
        displayName: user.display_name,
        avatar: user.avatar,
        background: user.background,
        tier: user.tier,
        role: normalizeRole(user.role),
      },
    });
  } catch (error) {
    console.error("Update profile error:", error);
    res.status(500).json({ error: "Internal server error" });
  }
});

return router;
}

export default createAuthRouter();
