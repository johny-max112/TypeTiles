const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const root = path.resolve(__dirname, "..");
const server = path.join(root, "server");
const admin = path.join(root, "admin");
const stagingRoot = path.join(root, "build", "desktop-lan");
const stagedServer = path.join(stagingRoot, "server");
const npmCli = process.env.npm_execpath;

function run(executable, args, cwd) {
  const result = spawnSync(executable, args, { cwd, stdio: "inherit", env: process.env });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${path.basename(executable)} exited with status ${result.status}.`);
}

async function main() {
  process.env.VITE_APP_MODE = "offline-solo";
  process.env.VITE_API_URL = "http://127.0.0.1:4173/api";
  process.env.VITE_DESKTOP_ROLE = "offline-solo";

  run(process.execPath, [path.join(root, "node_modules", "typescript", "bin", "tsc")], root);
  const { build } = await import("vite");
  await build({ root, mode: "desktop", base: "/", build: { outDir: path.join(root, "dist"), emptyOutDir: true } });

  process.env.VITE_APP_MODE = "lan-host";
  process.env.VITE_API_URL = "";
  process.env.VITE_DESKTOP_ROLE = "lan-host";
  await build({ root, mode: "desktop", base: "/", build: { outDir: path.join(root, "dist-lan"), emptyOutDir: true } });
  process.env.VITE_DESKTOP_ROLE = "lan-student-client";
  await build({ root, mode: "desktop", base: "/", build: { outDir: path.join(root, "dist-lan-client"), emptyOutDir: true } });

  run(process.execPath, [path.join(server, "node_modules", "typescript", "bin", "tsc")], server);
  run(process.execPath, [path.join(root, "node_modules", "typescript", "bin", "tsc"), "-p", path.join(admin, "tsconfig.json")], root);

  process.env.VITE_APP_MODE = "lan-host";
  process.env.VITE_API_URL = "/api";
  process.env.VITE_DESKTOP_ROLE = "lan-host-admin";
  await build({
    root: admin,
    configFile: path.join(admin, "vite.config.ts"),
    mode: "desktop",
    base: "/",
    build: { outDir: path.join(admin, "dist-host"), emptyOutDir: true },
  });
  process.env.VITE_DESKTOP_ROLE = "lan-admin-client";
  await build({
    root: admin,
    configFile: path.join(admin, "vite.config.ts"),
    mode: "desktop",
    base: "/",
    build: { outDir: path.join(admin, "dist-client"), emptyOutDir: true },
  });

  fs.mkdirSync(stagingRoot, { recursive: true });
  replaceDirectory(path.join(root, "dist-lan"), path.join(stagingRoot, "renderer-lan"));
  replaceDirectory(path.join(admin, "dist-host"), path.join(stagingRoot, "admin"));
  replaceDirectory(path.join(server, "dist"), path.join(stagedServer, "dist"));
  fs.copyFileSync(path.join(server, "package.json"), path.join(stagedServer, "package.json"));
  fs.copyFileSync(path.join(server, "package-lock.json"), path.join(stagedServer, "package-lock.json"));

  if (!npmCli) throw new Error("Run this script through npm run desktop:build so npm_execpath is available.");
  run(process.execPath, [npmCli, "ci", "--omit=dev", "--prefix", stagedServer], root);
  fs.rmSync(path.join(stagedServer, "node_modules", "node-gyp", "test", "fixtures", "server.key"), { force: true });
  const hostStage = path.join(stagingRoot, "host");
  replaceDirectory(path.join(root, "dist-lan"), path.join(hostStage, "renderer-lan"));
  replaceDirectory(path.join(admin, "dist-host"), path.join(hostStage, "admin-host"));
  replaceDirectory(stagedServer, path.join(hostStage, "server"));
  fs.copyFileSync(process.execPath, path.join(stagingRoot, "node.exe"));
  fs.copyFileSync(process.execPath, path.join(hostStage, "node.exe"));
  replaceDirectory(path.join(admin, "dist-client"), path.join(stagingRoot, "admin-client", "lan-admin-client"));
  replaceDirectory(path.join(root, "dist-lan-client"), path.join(stagingRoot, "student-client", "lan-student-client"));
}

function replaceDirectory(source, destination) {
  fs.rmSync(destination, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.cpSync(source, destination, { recursive: true });
}

main().catch((error) => {
  console.error("Desktop build failed:", error);
  process.exitCode = 1;
});
