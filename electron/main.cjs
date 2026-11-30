const { app, BrowserWindow, dialog, ipcMain } = require("electron");
const { fork } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { createLanClientProxy } = require("./lanClientProxy.cjs");
const { closeLanDiscoveryServer, startLanDiscoveryServer } = require("./lanDiscovery.cjs");

const FRONTEND_HOST = "127.0.0.1";
const FRONTEND_PORT = 4173;
const FRONTEND_ORIGIN = `http://${FRONTEND_HOST}:${FRONTEND_PORT}`;
const ADMIN_HOST = "127.0.0.1";
const ADMIN_PORT = 4174;
const ADMIN_ORIGIN = `http://${ADMIN_HOST}:${ADMIN_PORT}`;
const BACKEND_PORT_MIN = 20_000;
const BACKEND_PORT_MAX = 60_000;
const LAUNCH_ROLE = getLaunchRole();
const testDataDirectory = process.env.TYPE_TILES_TEST_DATA_DIR;
if (testDataDirectory && process.env.NODE_ENV === "test" && !app.isPackaged) {
  app.setPath("userData", path.join(path.resolve(testDataDirectory), LAUNCH_ROLE));
} else if (LAUNCH_ROLE === "lan-host") {
  preserveExistingLanUserData();
} else if (LAUNCH_ROLE === "lan-admin-client" || LAUNCH_ROLE === "lan-student-client") {
  const clientDataFolder = LAUNCH_ROLE === "lan-admin-client" ? "Type Tiles LAN Admin Client" : "Type Tiles LAN Student Client";
  app.setPath("userData", path.join(app.getPath("appData"), clientDataFolder));
}
const LAUNCH_ADMIN = LAUNCH_ROLE === "lan-host"
  && (process.argv.includes("--host-admin") || process.argv.includes("--admin"));
const SINGLE_INSTANCE = app.requestSingleInstanceLock({ mode: LAUNCH_ROLE, admin: LAUNCH_ADMIN });

let mainWindow;
let adminWindow;
let backendProcess;
let frontendServer;
let adminServer;
let lanDiscoverySocket;
let backendPort;
let currentMode;
let preloadPath;
let quitting = false;

if (!SINGLE_INSTANCE) {
  app.quit();
} else {
  app.on("second-instance", (_event, _argv, _workingDirectory, launch = {}) => {
    if (launch.mode && launch.mode !== currentMode) {
      dialog.showErrorBox("Type Tiles is already running", "Close the current Type Tiles mode before starting another mode.");
      return;
    }
    if (launch.admin && currentMode === "lan-host") {
      void openAdminWindow().catch((error) => dialog.showErrorBox("Admin window could not open", error.message));
      return;
    }
    focusWindow(mainWindow || adminWindow);
  });

  app.whenReady().then(startApplication).catch(async (error) => {
    console.error("Type Tiles startup failed:", error);
    await stopServices();
    dialog.showErrorBox("Type Tiles could not start", error instanceof Error ? error.message : String(error));
    app.quit();
  });

  app.on("before-quit", (event) => {
    if (quitting || (!backendProcess && !frontendServer)) return;
    event.preventDefault();
    quitting = true;
    void stopServices().finally(() => app.quit());
  });

  app.on("window-all-closed", () => app.quit());
}

async function startApplication() {
  if (process.platform !== "win32" && app.isPackaged) {
    throw new Error("The packaged Type Tiles application supports Windows only.");
  }

  currentMode = LAUNCH_ROLE;
  const paths = resolveApplicationPaths(currentMode);
  preloadPath = paths.preloadPath;
  const userData = app.getPath("userData");
  fs.mkdirSync(userData, { recursive: true });
  if (currentMode === "lan-admin-client" || currentMode === "lan-student-client") {
    if (!fs.existsSync(paths.rendererDir)) {
      throw new Error(`Client frontend build not found: ${paths.rendererDir}. Run npm run desktop:build first.`);
    }
    const clientProxy = createLanClientProxy({ userDataPath: userData });
    frontendServer = createFrontendServer(paths.rendererDir, null, { clientProxy });
    const port = await listen(frontendServer, 0, FRONTEND_HOST);
    const clientFrontendOrigin = `http://${FRONTEND_HOST}:${port}`;
    clientProxy.setLocalOrigin(clientFrontendOrigin);
    return openClientWindow(clientFrontendOrigin);
  }

  const isLanHost = currentMode === "lan-host";
  const databasePath = path.join(userData, isLanHost ? "typetiles-lan.sqlite" : "typetiles.sqlite");
  const jwtSecret = readOrCreateSecret(
    path.join(userData, isLanHost ? "lan-jwt-secret" : "offline-jwt-secret"),
    currentMode,
  );
  backendPort = await findAvailablePort(BACKEND_PORT_MIN, BACKEND_PORT_MAX);
  startBackend(paths, databasePath, jwtSecret, currentMode);
  await waitForBackend(backendPort, backendProcess);

  frontendServer = createFrontendServer(paths.rendererDir, backendPort, {
    hostStatus: isLanHost ? () => ({
      addresses: lanHostAddresses(),
      port: FRONTEND_PORT,
      backendRunning: Boolean(backendProcess && backendProcess.exitCode === null),
    }) : undefined,
    exposeHealth: isLanHost,
  });
  await listen(frontendServer, FRONTEND_PORT, isLanHost ? "0.0.0.0" : FRONTEND_HOST);
  if (isLanHost) {
    lanDiscoverySocket = await startLanDiscoveryServer({ httpPort: FRONTEND_PORT });
    if (!fs.existsSync(paths.adminRendererDir)) {
      throw new Error(`Admin frontend build not found: ${paths.adminRendererDir}. Run npm run desktop:build first.`);
    }
    adminServer = createFrontendServer(paths.adminRendererDir, backendPort);
    await listen(adminServer, ADMIN_PORT, ADMIN_HOST);
  }

  if (LAUNCH_ADMIN) return openAdminWindow();
  if (isLanHost) return openHostWindow();
  return openStudentWindow();
}

function getLaunchRole() {
  if (process.argv.includes("--lan-admin-client")) return "lan-admin-client";
  if (process.argv.includes("--lan-student-client")) return "lan-student-client";
  if (process.argv.includes("--lan-host")) return "lan-host";
  return "offline-solo";
}

function preserveExistingLanUserData() {
  const appData = app.getPath("appData");
  const candidates = [
    app.getPath("userData"),
    path.join(appData, "Type Tiles"),
    path.join(appData, "typetiles-desktop"),
  ];
  const existingLanData = candidates.find((candidate) =>
    fs.existsSync(path.join(candidate, "typetiles-lan.sqlite"))
    || fs.existsSync(path.join(candidate, "lan-jwt-secret")));
  if (existingLanData) app.setPath("userData", existingLanData);
}

function openHostWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) mainWindow = createWindow(`${FRONTEND_ORIGIN}/host`);
  focusWindow(mainWindow);
  return mainWindow.loadURL(`${FRONTEND_ORIGIN}/host`);
}

function openStudentWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) mainWindow = createWindow(FRONTEND_ORIGIN);
  focusWindow(mainWindow);
  return mainWindow.loadURL(FRONTEND_ORIGIN);
}

function openClientWindow(origin) {
  if (!mainWindow || mainWindow.isDestroyed()) mainWindow = createWindow(origin);
  focusWindow(mainWindow);
  return mainWindow.loadURL(origin);
}

function openAdminWindow() {
  if (!adminServer) throw new Error("The separate Admin Desktop is available only in LAN Host mode.");
  if (!adminWindow || adminWindow.isDestroyed()) adminWindow = createWindow(ADMIN_ORIGIN);
  focusWindow(adminWindow);
  return adminWindow.loadURL(ADMIN_ORIGIN);
}

ipcMain.handle("typetiles:open-host-admin", (event) => {
  if (currentMode !== "lan-host" || !mainWindow || event.sender !== mainWindow.webContents) {
    throw new Error("Only the LAN Host dashboard can open local Administrator setup.");
  }
  return openAdminWindow();
});

function focusWindow(window) {
  if (!window || window.isDestroyed()) return;
  if (window.isMinimized()) window.restore();
  window.focus();
}

function createWindow(origin) {
  const allowedOrigin = new URL(origin).origin;
  const window = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 640,
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: false,
    },
  });

  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event, url) => {
    if (!isLocalFrontendUrl(url, allowedOrigin)) event.preventDefault();
  });
  window.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  window.once("ready-to-show", () => window.show());
  window.on("closed", () => {
    if (mainWindow === window) mainWindow = undefined;
    if (adminWindow === window) adminWindow = undefined;
  });
  return window;
}

function resolveApplicationPaths(mode) {
  if (app.isPackaged) {
    const rendererResources = {
      "lan-admin-client": "lan-admin-client",
      "lan-host": "renderer-lan",
      "lan-student-client": "lan-student-client",
      "offline-solo": "renderer",
    };
    return {
      rendererDir: path.join(process.resourcesPath, rendererResources[mode]),
      adminRendererDir: path.join(process.resourcesPath, "admin-host"),
      serverDir: path.join(process.resourcesPath, "server"),
      serverEntry: path.join(process.resourcesPath, "server", "dist", "index.js"),
      nodeExecutable: path.join(process.resourcesPath, "node.exe"),
      preloadPath: path.join(__dirname, "preload.cjs"),
    };
  }

  const root = path.resolve(__dirname, "..");
  const rendererDirs = {
    "lan-admin-client": path.join(root, "admin", "dist-client"),
    "lan-host": path.join(root, "dist-lan"),
    "lan-student-client": path.join(root, "dist-lan-client"),
    "offline-solo": path.join(root, "dist"),
  };
  return {
    rendererDir: rendererDirs[mode],
    adminRendererDir: path.join(root, "admin", "dist-host"),
    serverDir: path.join(root, "server"),
    serverEntry: path.join(root, "server", "dist", "index.js"),
    nodeExecutable: process.env.TYPE_TILES_NODE_PATH || "node",
    preloadPath: path.join(__dirname, "preload.cjs"),
  };
}

function startBackend(paths, databasePath, jwtSecret, mode) {
  if (!fs.existsSync(paths.serverEntry)) {
    throw new Error(`Backend build not found: ${paths.serverEntry}. Run npm run desktop:build first.`);
  }
  if (!fs.existsSync(paths.rendererDir)) {
    throw new Error(`Frontend build not found: ${paths.rendererDir}. Run npm run desktop:build first.`);
  }

  const isLanHost = mode === "lan-host";
  const allowedOrigins = isLanHost
    ? [...new Set([FRONTEND_ORIGIN, ADMIN_ORIGIN, ...lanClientOrigins()])].join(",")
    : "";
  backendProcess = fork(paths.serverEntry, [], {
    cwd: paths.serverDir,
    execPath: paths.nodeExecutable,
    env: {
      APP_MODE: mode,
      DATABASE_PROVIDER: "sqlite",
      DATABASE_PATH: databasePath,
      ...(isLanHost ? { LAN_JWT_SECRET: jwtSecret } : { OFFLINE_JWT_SECRET: jwtSecret }),
      PORT: String(backendPort),
      NODE_ENV: "production",
      CLIENT_URL: FRONTEND_ORIGIN,
      ...(isLanHost ? { CLIENT_ORIGINS: allowedOrigins } : {}),
      ...(isLanHost ? { TRUST_PROXY: "loopback" } : {}),
      PATH: process.env.PATH || "",
      SystemRoot: process.env.SystemRoot || "",
      TEMP: process.env.TEMP || "",
      TMP: process.env.TMP || "",
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    windowsHide: true,
  });

  backendProcess.stdout.on("data", (chunk) => console.log(`[backend] ${chunk.toString().trimEnd()}`));
  backendProcess.stderr.on("data", (chunk) => console.error(`[backend] ${chunk.toString().trimEnd()}`));
  backendProcess.on("error", (error) => console.error("Backend process error:", error));
  backendProcess.on("exit", (code, signal) => {
    backendProcess = undefined;
    if (!quitting) {
      const message = `The local backend stopped unexpectedly (code ${code ?? "none"}, signal ${signal ?? "none"}).`;
      console.error(message);
      if (mainWindow) dialog.showErrorBox("Type Tiles backend stopped", message);
      app.quit();
    }
  });
}

function readOrCreateSecret(secretPath, mode) {
  const modeName = mode === "lan-host" ? "LAN Host" : "Offline Solo";
  try {
    const secret = fs.readFileSync(secretPath, "utf8").trim();
    if (secret.length < 32) throw new Error(`The saved ${modeName} secret is invalid. Back up your data and repair the secret file.`);
    return secret;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  const secret = crypto.randomBytes(48).toString("hex");
  try {
    fs.writeFileSync(secretPath, `${secret}\n`, { flag: "wx", mode: 0o600 });
    return secret;
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const existing = fs.readFileSync(secretPath, "utf8").trim();
    if (existing.length < 32) throw new Error(`The saved ${modeName} secret is invalid.`);
    return existing;
  }
}

async function findAvailablePort(minimum, maximum) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const candidate = crypto.randomInt(minimum, maximum + 1);
    const available = await new Promise((resolve) => {
      const probe = net.createServer();
      probe.once("error", () => resolve(false));
      probe.listen(candidate, FRONTEND_HOST, () => probe.close(() => resolve(true)));
    });
    if (available) return candidate;
  }
  throw new Error("Could not find an available loopback port for the local backend.");
}

async function waitForBackend(port, child) {
  const deadline = Date.now() + 30_000;
  let lastError;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`The local backend exited during startup (code ${child.exitCode}).`);
    try {
      const response = await fetch(`http://${FRONTEND_HOST}:${port}/health`, { signal: AbortSignal.timeout(1_500) });
      if (response.ok && (await response.json()).status === "ok") return;
      lastError = new Error(`Backend health returned HTTP ${response.status}.`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`The local backend did not become healthy within 30 seconds.${lastError ? ` ${lastError.message}` : ""}`);
}

function createFrontendServer(rendererDir, apiPort, options = {}) {
  const server = http.createServer((request, response) => {
    const url = new URL(request.url || "/", "http://127.0.0.1");
    if (options.clientProxy) {
      void options.clientProxy.handleRequest(request, response).then((handled) => {
        if (!handled) serveRendererFile(request, response, rendererDir, url);
      }).catch((error) => {
        console.error("LAN client request failed:", error);
        if (!response.headersSent) response.writeHead(500, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: "The LAN client could not process this request." }));
      });
      return;
    }
    if (url.pathname === "/desktop/status" && options.hostStatus) {
      if (request.method !== "GET") {
        response.writeHead(405, { Allow: "GET" }).end();
        return;
      }
      response.writeHead(200, {
        "Cache-Control": "no-store",
        "Content-Type": "application/json; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
      });
      response.end(JSON.stringify(options.hostStatus()));
      return;
    }
    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
      proxyApiRequest(request, response, apiPort);
      return;
    }
    if (url.pathname === "/health" && options.exposeHealth) {
      proxyApiRequest(request, response, apiPort);
      return;
    }
    serveRendererFile(request, response, rendererDir, url);
  });
  server.on("upgrade", (request, socket, head) => {
    if (options.clientProxy) {
      options.clientProxy.handleUpgrade(request, socket, head);
      return;
    }
    proxyWebSocketRequest(request, socket, head, apiPort);
  });
  return server;
}

function serveRendererFile(request, response, rendererDir, url) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405, { Allow: "GET, HEAD" }).end();
    return;
  }

  let decodedPath;
  try {
    decodedPath = decodeURIComponent(url.pathname);
  } catch {
    response.writeHead(400).end("Invalid request path");
    return;
  }
  const relativePath = decodedPath.replace(/^[/\\]+/, "") || "index.html";
  const resolvedRoot = path.resolve(rendererDir);
  let filePath = path.resolve(resolvedRoot, relativePath);
  if (filePath !== resolvedRoot && !filePath.startsWith(`${resolvedRoot}${path.sep}`)) {
    response.writeHead(403).end("Forbidden");
    return;
  }
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) filePath = path.join(resolvedRoot, "index.html");
  const mimeType = contentType(filePath);
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Referrer-Policy", "no-referrer");
  if (mimeType) response.setHeader("Content-Type", mimeType);
  if (request.method === "HEAD") {
    response.writeHead(200).end();
    return;
  }
  fs.createReadStream(filePath).on("error", () => {
    if (!response.headersSent) response.writeHead(500);
    response.end("Unable to read application asset");
  }).pipe(response);
}

function proxyWebSocketRequest(request, socket, head, port) {
  if (request.url !== "/ws") {
    socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  const upstream = net.connect(port, "127.0.0.1", () => {
    upstream.write(`${request.method} ${request.url} HTTP/${request.httpVersion}\r\n`);
    for (let index = 0; index < request.rawHeaders.length; index += 2) {
      upstream.write(`${request.rawHeaders[index]}: ${request.rawHeaders[index + 1]}\r\n`);
    }
    upstream.write("\r\n");
    if (head.length) upstream.write(head);
    socket.pipe(upstream).pipe(socket);
  });
  upstream.on("error", () => socket.destroy());
  socket.on("error", () => upstream.destroy());
}

function proxyApiRequest(request, response, port) {
  const upstream = http.request({
    hostname: FRONTEND_HOST,
    port,
    path: request.url,
    method: request.method,
    headers: {
      ...request.headers,
      host: `${FRONTEND_HOST}:${port}`,
      "x-forwarded-for": request.socket.remoteAddress || "",
    },
  }, (upstreamResponse) => {
    response.writeHead(upstreamResponse.statusCode || 502, upstreamResponse.headers);
    upstreamResponse.pipe(response);
  });
  upstream.on("error", () => {
    if (!response.headersSent) response.writeHead(502, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: "The local Type Tiles backend is unavailable." }));
  });
  request.pipe(upstream);
}

function contentType(filePath) {
  return ({
    ".css": "text/css; charset=utf-8",
    ".html": "text/html; charset=utf-8",
    ".ico": "image/x-icon",
    ".jpeg": "image/jpeg",
    ".jpg": "image/jpeg",
    ".js": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".png": "image/png",
    ".svg": "image/svg+xml",
    ".webp": "image/webp",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
  })[path.extname(filePath).toLowerCase()];
}

function isLocalFrontendUrl(value, allowedOrigin) {
  try {
    const url = new URL(value);
    return url.origin === allowedOrigin;
  } catch {
    return false;
  }
}

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.removeListener("error", reject);
      resolve(server.address().port);
    });
  });
}

async function stopServices() {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.destroy();
  mainWindow = undefined;
  if (adminWindow && !adminWindow.isDestroyed()) adminWindow.destroy();
  adminWindow = undefined;

  const child = backendProcess;
  if (child && child.exitCode === null) {
    const exited = new Promise((resolve) => child.once("exit", resolve));
    if (child.connected) child.send({ type: "shutdown" });
    const didExit = await Promise.race([
      exited.then(() => true),
      new Promise((resolve) => setTimeout(() => resolve(false), 8_000)),
    ]);
    if (!didExit && child.exitCode === null) child.kill();
  }
  backendProcess = undefined;

  await closeFrontendServer(adminServer);
  adminServer = undefined;
  await closeLanDiscoveryServer(lanDiscoverySocket);
  lanDiscoverySocket = undefined;
  await closeFrontendServer(frontendServer);
  frontendServer = undefined;
}

function closeFrontendServer(server) {
  if (!server) return Promise.resolve();
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

function lanClientOrigins() {
  const origins = [];
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const address of addresses || []) {
      if (address.family !== "IPv4" || address.internal || !isPrivateIpv4(address.address)) continue;
      origins.push(`http://${address.address}:${FRONTEND_PORT}`);
    }
  }
  return origins;
}

function lanHostAddresses() {
  const addresses = [];
  for (const interfaces of Object.values(os.networkInterfaces())) {
    for (const address of interfaces || []) {
      if (address.family === "IPv4" && !address.internal && isPrivateIpv4(address.address)) {
        addresses.push(address.address);
      }
    }
  }
  return [...new Set(addresses)].sort();
}

function isPrivateIpv4(value) {
  const parts = value.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  return parts[0] === 10
    || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31)
    || (parts[0] === 192 && parts[1] === 168);
}
