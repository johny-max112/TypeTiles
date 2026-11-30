import { closeDatabase, initializeDatabase } from "../src/db.js";
import { getApplicationMode } from "../src/appMode.js";
import { bootstrapLanAdministrator } from "../src/lanBootstrap.js";

function readHidden(prompt: string): Promise<string> {
  if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== "function") {
    return Promise.reject(new Error("Run the bootstrap command in an interactive terminal so the password is not echoed."));
  }
  return new Promise((resolve, reject) => {
    const input = process.stdin;
    let value = "";
    process.stdout.write(prompt);
    input.setRawMode(true);
    input.resume();
    input.setEncoding("utf8");
    const finish = (error?: Error) => {
      input.removeListener("data", onData);
      input.setRawMode(false);
      input.pause();
      process.stdout.write("\n");
      if (error) reject(error); else resolve(value);
    };
    const onData = (chunk: string) => {
      for (const character of chunk) {
        if (character === "\u0003") return finish(new Error("Bootstrap cancelled."));
        if (character === "\r" || character === "\n") return finish();
        if (character === "\u007f" || character === "\b") value = value.slice(0, -1);
        else if (character >= " ") value += character;
      }
    };
    input.on("data", onData);
  });
}

async function main() {
  if (getApplicationMode() !== "lan-host") {
    throw new Error("Set APP_MODE=lan-host before bootstrapping the local Administrator.");
  }
  const username = process.argv[2] || (await readHidden("Administrator username: ")).trim();
  const password = await readHidden("Administrator password (hidden): ");
  const confirmation = await readHidden("Confirm password (hidden): ");
  if (password !== confirmation) throw new Error("Passwords do not match.");

  await initializeDatabase();
  try {
    await bootstrapLanAdministrator(username, password);
    console.log("LAN Administrator created. Bootstrap is permanently marked complete for this database.");
  } finally {
    await closeDatabase();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "LAN Administrator bootstrap failed.");
  process.exitCode = 1;
});
