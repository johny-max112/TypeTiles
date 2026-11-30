const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const root = path.resolve(__dirname, "..");
const profiles = {
  "lan-admin": {
    config: "electron-builder.lan-admin.yml",
    output: path.join(root, "release", "lan-admin"),
  },
  "lan-host": {
    config: "electron-builder.lan-host.yml",
    output: path.join(root, "release", "lan-host"),
  },
  "lan-student": {
    config: "electron-builder.lan-student.yml",
    output: path.join(root, "release", "lan-student"),
  },
};

function main() {
  const profile = profiles[process.argv[2]];
  if (!profile) throw new Error("Specify one of: lan-host, lan-admin, lan-student.");
  if (fs.existsSync(profile.output) && fs.readdirSync(profile.output).length > 0) {
    throw new Error(`Refusing to overwrite existing release files in ${profile.output}. Move or back them up before packaging.`);
  }

  const builderCli = path.join(root, "node_modules", "electron-builder", "cli.js");
  if (!fs.existsSync(builderCli)) throw new Error("electron-builder is missing. Restore the existing project dependencies first.");
  const result = spawnSync(process.execPath, [
    builderCli,
    "--config",
    profile.config,
    "--win",
    "nsis",
    "--x64",
  ], { cwd: root, stdio: "inherit", env: process.env });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`electron-builder exited with status ${result.status}.`);
}

try {
  main();
} catch (error) {
  console.error("LAN installer packaging failed:", error);
  process.exitCode = 1;
}
