import sqlite3 from "sqlite3";
import { open, Database } from "sqlite";
import path from "path";
import { fileURLToPath } from "url";
import fs from "fs";
import type { ApplicationDatabase, DatabasePool } from "./databaseTypes.js";
import { createPostgresPool, PostgresDatabase, postgresTransaction } from "./postgresDatabase.js";
import { getApplicationMode, validateApplicationMode } from "./appMode.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let db: ApplicationDatabase | null = null;
let postgresPool: DatabasePool | null = null;

export async function initializeDatabase(options: { postgresPool?: DatabasePool } = {}): Promise<ApplicationDatabase> {
  const mode = validateApplicationMode();
  if (db) return db;

  const provider = options.postgresPool ? "postgres" : (process.env.DATABASE_PROVIDER || "sqlite").trim().toLowerCase();
  if (provider !== "sqlite" && provider !== "postgres") throw new Error("DATABASE_PROVIDER must be sqlite or postgres.");
  if (mode === "offline-solo" && provider !== "sqlite") throw new Error("Offline Solo requires SQLite; PostgreSQL is not available in this mode.");
  if (provider === "postgres") {
    const pool = options.postgresPool || createPostgresPool();
    try {
      const database = new PostgresDatabase((sql, values) => pool.query(sql, values), () => pool.end());
      await database.get("SELECT 1 AS connected");
      let version;
      try {
        version = await database.get("SELECT version FROM public.typetiles_schema_migrations WHERE version = ?", "20261018000100");
      } catch { throw new Error("Apply the Type Tiles initial migration in Supabase before starting the backend."); }
      if (!version) throw new Error("Apply the Type Tiles initial migration in Supabase before starting the backend.");
      const ownership = await database.get("SELECT version FROM public.typetiles_schema_migrations WHERE version = ?", "20261108000100");
      if (!ownership) throw new Error("Apply the Type Tiles classroom ownership migration before starting the backend.");
      const customDecks = await database.get("SELECT version FROM public.typetiles_schema_migrations WHERE version = ?", "20261123000100");
      if (!customDecks) throw new Error("Apply the Type Tiles custom decks migration before starting the backend.");
      const onboarding = await database.get("SELECT version FROM public.typetiles_schema_migrations WHERE version = ?", "20261124000100");
      if (!onboarding) throw new Error("Apply the Type Tiles first-time onboarding migration before starting the backend.");
      postgresPool = pool;
      activeProvider = "postgres";
      db = database;
      return database;
    } catch (error) { await pool.end(); throw error; }
  }

  const dbPath = process.env.DATABASE_PATH || path.join(__dirname, "..", "data", "typetiles.db");

  // Ensure data directory exists
  const dataDir = path.dirname(dbPath);
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }

  const database = await open({
    filename: dbPath,
    driver: sqlite3.Database,
  });

  try {
    await database.exec("PRAGMA foreign_keys = ON");
    await database.exec("PRAGMA busy_timeout = 5000");
    await assertDatabaseScopeBeforeMigrations(database, mode);
    await database.exec("PRAGMA journal_mode = WAL");

    await createTables(database);
    await ensureDatabaseScope(database, mode);

    db = database;
    activeProvider = "sqlite";
    return db;
  } catch (error) {
    await database.close();
    throw error;
  }
}

let activeProvider: "sqlite" | "postgres" | null = null;

async function createTables(db: Database) {
  const onlineMode = getApplicationMode() === "online";
  // Users table
  await db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      email TEXT UNIQUE,
      password_hash TEXT NOT NULL,
      display_name TEXT NOT NULL,
      avatar TEXT,
      tier TEXT DEFAULT 'Volt',
      role TEXT DEFAULT 'player',
      account_type TEXT NOT NULL DEFAULT 'online' CHECK (account_type IN ('online', 'offline', 'lan')),
      is_banned INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  const userColumns = await db.all<{ name: string }[]>("PRAGMA table_info(users)");
  if (!userColumns.some((column) => column.name === "background")) {
    await db.exec("ALTER TABLE users ADD COLUMN background TEXT");
  }
  if (!userColumns.some((column) => column.name === "session_version")) {
    await db.exec("ALTER TABLE users ADD COLUMN session_version INTEGER NOT NULL DEFAULT 0");
  }
  // Recheck under a write lock: only the first successful migration accepts legacy rows.
  await db.exec("BEGIN IMMEDIATE");
  try {
    const columns = await db.all<{ name: string }[]>("PRAGMA table_info(users)");
    const firstMigration = !columns.some((column) => column.name === "email_verified");
    if (firstMigration) await db.exec("ALTER TABLE users ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 0");
    if (!columns.some((column) => column.name === "email_verified_at")) {
      await db.exec("ALTER TABLE users ADD COLUMN email_verified_at INTEGER");
    }
    if (firstMigration) await db.exec("UPDATE users SET email_verified = 1, email_verified_at = NULL");
    if (onlineMode) {
      await db.exec(`
        CREATE TABLE IF NOT EXISTS email_verification_codes (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          code_hash TEXT NOT NULL,
          expires_at INTEGER NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0,
          consumed_at INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS email_verification_user_created ON email_verification_codes(user_id, created_at);
        CREATE TABLE IF NOT EXISTS email_verification_rate_limits (
          key TEXT PRIMARY KEY,
          window_start INTEGER NOT NULL,
          count INTEGER NOT NULL,
          last_request INTEGER NOT NULL
        );
      `);
    }
    await db.exec("COMMIT");
  } catch (error) {
    await db.exec("ROLLBACK");
    throw error;
  }
  await migrateNullableUserEmail(db);
  await db.exec(`
    CREATE TABLE IF NOT EXISTS user_onboarding (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'eligible' CHECK (status IN ('eligible', 'completed', 'skipped')),
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await db.exec(`
    CREATE TABLE IF NOT EXISTS application_metadata (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS lan_host_setup (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      admin_user_id INTEGER NOT NULL UNIQUE REFERENCES users(id),
      completed_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  if (onlineMode) {
    await db.exec(`
      CREATE TABLE IF NOT EXISTS password_reset_codes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        code_hash TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        consumed_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS password_reset_user_created ON password_reset_codes(user_id, created_at);
      CREATE TABLE IF NOT EXISTS password_reset_rate_limits (
        key TEXT PRIMARY KEY,
        window_start INTEGER NOT NULL,
        count INTEGER NOT NULL,
        last_request INTEGER NOT NULL
      );
    `);
  }

  // User stats table
  await db.exec(`
    CREATE TABLE IF NOT EXISTS user_stats (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL UNIQUE,
      games_played INTEGER DEFAULT 0,
      wins INTEGER DEFAULT 0,
      losses INTEGER DEFAULT 0,
      total_score INTEGER DEFAULT 0,
      best_wpm INTEGER DEFAULT 0,
      avg_accuracy REAL DEFAULT 0.0,
      top_combo INTEGER DEFAULT 0,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )
  `);

  // Matches table
  await db.exec(`
    CREATE TABLE IF NOT EXISTS matches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      mode TEXT NOT NULL,
      difficulty TEXT NOT NULL,
      round_time INTEGER DEFAULT 90,
      word_set TEXT NOT NULL,
      status TEXT DEFAULT 'active',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      ended_at DATETIME
    )
  `);

  // Additive migration: existing matches and LAN defaults retain word gameplay.
  const matchColumns = await db.all<{ name: string }[]>("PRAGMA table_info(matches)");

  await db.exec(`
    CREATE TABLE IF NOT EXISTS custom_decks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      teacher_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      practice_format TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      CHECK (status IN ('active', 'archived'))
    );
    CREATE INDEX IF NOT EXISTS custom_decks_teacher_status
      ON custom_decks(teacher_user_id, status);

    CREATE TABLE IF NOT EXISTS custom_deck_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      deck_id INTEGER NOT NULL REFERENCES custom_decks(id) ON DELETE CASCADE,
      prompt TEXT,
      answer TEXT NOT NULL,
      sort_order INTEGER NOT NULL,
      UNIQUE (deck_id, sort_order)
    );
    CREATE INDEX IF NOT EXISTS custom_deck_items_deck_order
      ON custom_deck_items(deck_id, sort_order);
  `);

  if (!matchColumns.some((column) => column.name === "owner_user_id")) {
    // Historical ownership is unknown; never infer it from participation.
    await db.exec("ALTER TABLE matches ADD COLUMN owner_user_id INTEGER REFERENCES users(id)");
  }
  if (!matchColumns.some((column) => column.name === "practice_format")) {
    await db.exec("ALTER TABLE matches ADD COLUMN practice_format TEXT NOT NULL DEFAULT 'word-phrase'");
  }
  if (!matchColumns.some((column) => column.name === "custom_deck_id")) {
    await db.exec("ALTER TABLE matches ADD COLUMN custom_deck_id INTEGER REFERENCES custom_decks(id) ON DELETE SET NULL");
  }
  if (!matchColumns.some((column) => column.name === "custom_deck_snapshot")) {
    await db.exec("ALTER TABLE matches ADD COLUMN custom_deck_snapshot TEXT");
  }

  // Match participants table
  await db.exec(`
    CREATE TABLE IF NOT EXISTS match_participants (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      match_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      score INTEGER DEFAULT 0,
      wpm INTEGER DEFAULT 0,
      accuracy REAL DEFAULT 0.0,
      position INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (match_id) REFERENCES matches(id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )
  `);
  const participantColumns = await db.all<{ name: string }[]>("PRAGMA table_info(match_participants)");
  const participantMigrations = [
    ["completed_words", "INTEGER DEFAULT 0"],
    ["error_rate", "REAL DEFAULT 0.0"],
    ["end_reason", "TEXT"],
    ["remaining_lives", "INTEGER DEFAULT 0"],
  ] as const;
  for (const [name, definition] of participantMigrations) {
    if (!participantColumns.some((column) => column.name === name)) {
      await db.exec(`ALTER TABLE match_participants ADD COLUMN ${name} ${definition}`);
    }
    const matchColumns = await db.all<{ name: string }[]>("PRAGMA table_info(matches)");
    if (!matchColumns.some((column) => column.name === "background")) {
      await db.exec("ALTER TABLE matches ADD COLUMN background TEXT DEFAULT 'blues'");
    }
  }

  // Match results/history table
  await db.exec(`
    CREATE TABLE IF NOT EXISTS match_results (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      match_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      result TEXT NOT NULL,
      rank_change INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (match_id) REFERENCES matches(id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )
  `);

  // Admin logs table
  await db.exec(`
    CREATE TABLE IF NOT EXISTS admin_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      admin_id INTEGER NOT NULL,
      action TEXT NOT NULL,
      target_user_id INTEGER,
      details TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (admin_id) REFERENCES users(id),
      FOREIGN KEY (target_user_id) REFERENCES users(id)
    )
  `);

  await db.exec(`
    CREATE TABLE IF NOT EXISTS feedback (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      message TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )
  `);

  console.log("✓ Database tables initialized");
}

async function migrateNullableUserEmail(db: Database): Promise<void> {
  let columns = await db.all<{ name: string; notnull: number }[]>("PRAGMA table_info(users)");
  if (!columns.some((column) => column.name === "account_type")) {
    await db.exec("ALTER TABLE users ADD COLUMN account_type TEXT NOT NULL DEFAULT 'online' CHECK (account_type IN ('online', 'offline', 'lan'))");
    columns = await db.all("PRAGMA table_info(users)");
  }

  const emailColumn = columns.find((column) => column.name === "email");
  if (!emailColumn) throw new Error("SQLite users table is missing its email column.");
  const table = await db.get<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type='table' AND name='users'");
  const supportsLanAccounts = Boolean(table?.sql && /'lan'/.test(table.sql));
  if (!emailColumn.notnull && supportsLanAccounts) return;
  const previousSequence = await db.get<{ seq: number }>("SELECT seq FROM sqlite_sequence WHERE name = 'users'");

  await db.exec("PRAGMA foreign_keys = OFF");
  try {
    await db.exec("BEGIN IMMEDIATE");
    await db.exec(`
      CREATE TABLE users_nullable_email (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT UNIQUE NOT NULL,
        email TEXT UNIQUE,
        password_hash TEXT NOT NULL,
        display_name TEXT NOT NULL,
        avatar TEXT,
        tier TEXT DEFAULT 'Volt',
        role TEXT DEFAULT 'player',
        account_type TEXT NOT NULL DEFAULT 'online' CHECK (account_type IN ('online', 'offline', 'lan')),
        is_banned INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        background TEXT,
        session_version INTEGER NOT NULL DEFAULT 0,
        email_verified INTEGER NOT NULL DEFAULT 0,
        email_verified_at INTEGER
      );
      INSERT INTO users_nullable_email (
        id, username, email, password_hash, display_name, avatar, tier, role,
        account_type, is_banned, created_at, updated_at, background, session_version,
        email_verified, email_verified_at
      )
      SELECT
        id, username, email, password_hash, display_name, avatar, tier, role,
        account_type, is_banned, created_at, updated_at, background, session_version,
        email_verified, email_verified_at
      FROM users;
      DROP TABLE users;
      ALTER TABLE users_nullable_email RENAME TO users;
    `);
    if (previousSequence) {
      const currentSequence = await db.get<{ seq: number }>("SELECT seq FROM sqlite_sequence WHERE name = 'users'");
      const sequence = Math.max(previousSequence.seq, currentSequence?.seq ?? 0);
      if (currentSequence) {
        await db.run("UPDATE sqlite_sequence SET seq = ? WHERE name = 'users'", sequence);
      } else {
        await db.run("INSERT INTO sqlite_sequence (name, seq) VALUES ('users', ?)", sequence);
      }
    }
    await db.exec("COMMIT");
  } catch (error) {
    await db.exec("ROLLBACK");
    throw error;
  } finally {
    await db.exec("PRAGMA foreign_keys = ON");
  }

  const violations = await db.all("PRAGMA foreign_key_check");
  if (violations.length) throw new Error("SQLite users migration found broken foreign-key relationships; startup was stopped.");
}

async function ensureDatabaseScope(database: Database, mode: ReturnType<typeof getApplicationMode>): Promise<void> {
  const stored = await database.get<{ value: string }>(
    "SELECT value FROM application_metadata WHERE key='database_scope'",
  );
  if (stored) {
    if (stored.value !== mode) {
      throw new Error(`This SQLite database belongs to ${stored.value}; refusing to open it in ${mode} mode.`);
    }
    return;
  }

  if (mode === "lan-host") {
    const nonLanAccounts = await database.get<{ count: number }>(
      "SELECT COUNT(*) AS count FROM users WHERE account_type <> 'lan'",
    );
    if ((nonLanAccounts?.count ?? 0) > 0) {
      throw new Error("LAN Host requires a dedicated SQLite database. Existing non-LAN accounts were not imported.");
    }
  }

  await database.run("INSERT INTO application_metadata (key, value) VALUES ('database_scope', ?)", mode);
}

async function assertDatabaseScopeBeforeMigrations(
  database: Database,
  mode: ReturnType<typeof getApplicationMode>,
): Promise<void> {
  const metadataTable = await database.get(
    "SELECT name FROM sqlite_master WHERE type='table' AND name='application_metadata'",
  );
  if (metadataTable) {
    const stored = await database.get<{ value: string }>(
      "SELECT value FROM application_metadata WHERE key='database_scope'",
    );
    if (stored && stored.value !== mode) {
      throw new Error(`This SQLite database belongs to ${stored.value}; refusing to open it in ${mode} mode.`);
    }
    if (stored) return;
  }

  const usersTable = await database.get(
    "SELECT name FROM sqlite_master WHERE type='table' AND name='users'",
  );
  if (!usersTable) return;
  const columns = await database.all<{ name: string }[]>("PRAGMA table_info(users)");
  const accountTypeColumn = columns.some((column) => column.name === "account_type");
  if (!accountTypeColumn) {
    if (mode === "lan-host" && (await database.get("SELECT id FROM users LIMIT 1"))) {
      throw new Error("LAN Host requires a dedicated SQLite database.");
    }
    return;
  }

  const expectedType = mode === "offline-solo" ? "offline" : mode === "lan-host" ? "lan" : "online";
  const otherAccounts = await database.get(
    "SELECT id FROM users WHERE account_type <> ? LIMIT 1",
    expectedType,
  );
  if (otherAccounts) {
    throw new Error(`This SQLite database contains accounts outside ${mode} mode; refusing to open it.`);
  }
}

export function getDatabase(): ApplicationDatabase {
  if (!db) {
    throw new Error("Database not initialized. Call initializeDatabase() first.");
  }
  return db;
}

export function getDatabaseProvider(): "sqlite" | "postgres" {
  if (!activeProvider) throw new Error("Database provider is not initialized.");
  return activeProvider;
}

export async function closeDatabase() {
  if (db) {
    await db.close();
    db = null;
    postgresPool = null;
    activeProvider = null;
  }
}

// A dedicated connection/client owns every authentication transaction.
export async function databaseTransaction<T>(work: (database: ApplicationDatabase) => Promise<T>): Promise<T> {
  const database = getDatabase();
  if (postgresPool) return postgresTransaction(postgresPool, work);
  const file = await database.get<{ file: string }>("SELECT file FROM pragma_database_list WHERE name = 'main'");
  if (!file?.file) throw new Error("Authentication requires a file-backed SQLite database.");
  const connection = await open({ filename: file.file, driver: sqlite3.Database });
  try {
    await connection.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
    try {
      const result = await work(connection);
      await connection.exec("COMMIT");
      return result;
    } catch (error) { await connection.exec("ROLLBACK"); throw error; }
  } finally { await connection.close(); }
}
