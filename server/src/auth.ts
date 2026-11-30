import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import { randomBytes } from "crypto";
import { getApplicationMode, type ApplicationMode } from "./appMode.js";

const developmentSecret = randomBytes(32).toString("hex");
export function jwtSecret(): string {
  const mode = getApplicationMode();
  if (mode !== "online") {
    const secretName = mode === "lan-host" ? "LAN_JWT_SECRET" : "OFFLINE_JWT_SECRET";
    const secret = process.env[secretName]?.trim();
    const otherLocalSecret = mode === "lan-host"
      ? process.env.OFFLINE_JWT_SECRET?.trim()
      : process.env.LAN_JWT_SECRET?.trim();
    if (!secret || secret.length < 32 || /change.this|replace|your.*secret/i.test(secret)
      || secret === process.env.JWT_SECRET?.trim()
      || secret === otherLocalSecret) {
      throw new Error(`${mode === "lan-host" ? "LAN Host" : "Offline Solo"} requires a strong ${secretName} distinct from other application secrets.`);
    }
    return secret;
  }

  const secret = process.env.JWT_SECRET?.trim();
  const strong = Boolean(secret && secret.length >= 32 && !/change.this|replace|your.*secret/i.test(secret));
  if (process.env.NODE_ENV === "production" && !strong) {
    throw new Error("Production requires a strong configured JWT_SECRET of at least 32 characters.");
  }
  return strong ? secret! : developmentSecret;
}
const JWT_EXPIRY = "15m";

export interface JWTPayload {
  userId: number;
  username: string;
  role: string;
  sessionVersion?: number;
  authMode?: ApplicationMode;
}

export type AppRole = "student" | "teacher" | "admin";

export function normalizeRole(role: string | undefined): AppRole {
  if (role === "admin" || role === "teacher") return role;
  return "student";
}

export async function hashPassword(password: string): Promise<string> {
  const salt = await bcrypt.genSalt(10);
  return bcrypt.hash(password, salt);
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

export function generateToken(payload: JWTPayload): string {
  const authMode = payload.authMode ?? getApplicationMode();
  const claims = { ...payload, sessionVersion: payload.sessionVersion ?? 0 };
  if (authMode !== "online") claims.authMode = authMode;
  else delete claims.authMode;
  return jwt.sign(claims, jwtSecret(), { expiresIn: JWT_EXPIRY });
}

export function verifyToken(token: string): JWTPayload | null {
  try {
    const payload = jwt.verify(token, jwtSecret(), { algorithms: ["HS256"], maxAge: "15m" }) as JWTPayload;
    if (!Number.isInteger(payload.userId) || !Number.isInteger(payload.sessionVersion) || payload.sessionVersion! < 0 || typeof (payload as any).exp !== "number") return null;
    return payload;
  } catch (error) {
    return null;
  }
}

export function decodeToken(token: string): JWTPayload | null {
  try {
    return jwt.decode(token) as JWTPayload;
  } catch (error) {
    return null;
  }
}
