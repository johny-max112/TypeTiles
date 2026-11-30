import { databaseTransaction, getDatabaseProvider } from "./db.js";
import { getApplicationMode } from "./appMode.js";
import { hashPassword } from "./auth.js";

const USERNAME_PATTERN = /^[a-z0-9_]{3,24}$/;

export async function bootstrapLanAdministrator(usernameInput: string, password: string): Promise<void> {
  if (getApplicationMode() !== "lan-host" || getDatabaseProvider() !== "sqlite") {
    throw new Error("LAN Administrator bootstrap is available only in LAN Host mode.");
  }

  const username = usernameInput.trim().toLowerCase();
  if (!USERNAME_PATTERN.test(username)) {
    throw new Error("Username must be 3-24 characters using letters, numbers, or underscores.");
  }
  if (typeof password !== "string" || password.length < 12 || Buffer.byteLength(password, "utf8") > 72) {
    throw new Error("Administrator password must be at least 12 characters and at most 72 UTF-8 bytes.");
  }

  const passwordHash = await hashPassword(password);
  const outcome = await databaseTransaction(async (db) => {
    const setup = await db.get("SELECT id FROM lan_host_setup WHERE id = 1");
    if (setup) return "complete";
    const existingAdmin = await db.get("SELECT id FROM users WHERE account_type = 'lan' AND role = 'admin' LIMIT 1");
    if (existingAdmin) return "unmarked-admin";
    const existingUsername = await db.get("SELECT id FROM users WHERE lower(username) = ?", username);
    if (existingUsername) return "username";

    const result = await db.run(
      `INSERT INTO users
       (username, email, password_hash, display_name, role, account_type, email_verified)
       VALUES (?, NULL, ?, ?, 'admin', 'lan', 1)`,
      username,
      passwordHash,
      username,
    );
    if (typeof result.lastID !== "number") throw new Error("LAN Administrator creation did not return a user ID.");
    await db.run("INSERT INTO user_stats (user_id) VALUES (?)", result.lastID);
    await db.run("INSERT INTO lan_host_setup (id, admin_user_id) VALUES (1, ?)", result.lastID);
    return "created";
  });

  if (outcome === "complete") throw new Error("LAN Administrator bootstrap has already been completed.");
  if (outcome === "unmarked-admin") throw new Error("A LAN Administrator already exists without a bootstrap marker; refusing to reset or replace it.");
  if (outcome === "username") throw new Error("That username already exists in the LAN Host database.");
}
