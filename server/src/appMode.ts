import path from "path";

export type ApplicationMode = "online" | "offline-solo" | "lan-host";

export function getApplicationMode(): ApplicationMode {
  const mode = (process.env.APP_MODE || "online").trim().toLowerCase();
  if (mode !== "online" && mode !== "offline-solo" && mode !== "lan-host") {
    throw new Error("APP_MODE must be online, offline-solo, or lan-host.");
  }
  return mode;
}

export function validateApplicationMode(): ApplicationMode {
  const mode = getApplicationMode();
  if (mode === "online") return mode;

  if (process.env.DATABASE_PROVIDER?.trim().toLowerCase() !== "sqlite") {
    throw new Error(`${mode === "lan-host" ? "LAN Host" : "Offline Solo"} requires DATABASE_PROVIDER=sqlite.`);
  }

  const databasePath = process.env.DATABASE_PATH?.trim();
  if (!databasePath || databasePath === ":memory:" || !path.isAbsolute(databasePath)) {
    throw new Error(`${mode === "lan-host" ? "LAN Host" : "Offline Solo"} requires DATABASE_PATH to be an absolute file path.`);
  }

  const secretName = mode === "lan-host" ? "LAN_JWT_SECRET" : "OFFLINE_JWT_SECRET";
  const secret = process.env[secretName]?.trim();
  const otherLocalSecret = mode === "lan-host"
    ? process.env.OFFLINE_JWT_SECRET?.trim()
    : process.env.LAN_JWT_SECRET?.trim();
  if (!secret || secret.length < 32 || /change.this|replace|your.*secret/i.test(secret)
    || secret === process.env.JWT_SECRET?.trim()
    || secret === otherLocalSecret) {
    throw new Error(`${mode === "lan-host" ? "LAN Host" : "Offline Solo"} requires a strong ${secretName} of at least 32 characters, distinct from other application secrets.`);
  }

  if (mode === "offline-solo" && (process.env.AUTH_COOKIE_SAME_SITE || "lax") === "none") {
    throw new Error("Offline Solo does not support AUTH_COOKIE_SAME_SITE=none.");
  }

  if (process.env.NODE_ENV === "production" && mode === "offline-solo") {
    const clientUrl = process.env.CLIENT_URL?.trim();
    let url: URL | undefined;
    try { if (clientUrl) url = new URL(clientUrl); } catch { /* Report a safe configuration error below. */ }
    if (!url || url.origin !== clientUrl || url.protocol !== "http:"
      || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
      throw new Error("Offline Solo production requires CLIENT_URL to be an exact HTTP localhost origin.");
    }
  }

  if (process.env.NODE_ENV === "production" && mode === "lan-host") {
    const clientUrl = process.env.CLIENT_URL?.trim();
    let url: URL | undefined;
    try { if (clientUrl) url = new URL(clientUrl); } catch { /* Report a safe configuration error below. */ }
    if (!url || url.origin !== clientUrl || url.protocol !== "http:"
      || !url.port || url.username || url.password || url.search || url.hash) {
      throw new Error("LAN Host production requires CLIENT_URL to be an exact HTTP origin with an explicit port.");
    }
    if (!process.env.CLIENT_ORIGINS?.trim()) {
      throw new Error("LAN Host production requires CLIENT_ORIGINS to list the host's HTTP LAN origins.");
    }
  }

  return mode;
}
