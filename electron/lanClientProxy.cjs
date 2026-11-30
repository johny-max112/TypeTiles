const fs = require("node:fs");
const crypto = require("node:crypto");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");
const { discoverLanHosts } = require("./lanDiscovery.cjs");

const SESSION_COOKIE = "typetiles_session";
const MAX_CONFIG_BODY = 2_048;
const DEFAULT_HEALTH_TIMEOUT_MS = 2_500;

function isPrivateIPv4(value, allowLoopback = false) {
  if (typeof value !== "string" || net.isIP(value) !== 4) return false;
  const [a, b] = value.split(".").map(Number);
  if (allowLoopback && a === 127) return true;
  return a === 10
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168);
}

function validateLanHost(input, allowLoopback = false) {
  if (!input || typeof input !== "object"
    || !isPrivateIPv4(input.ip, allowLoopback)
    || !Number.isInteger(input.port)
    || input.port < 1024
    || input.port > 65535) {
    throw new Error("Enter a private IPv4 address and a port from 1024 to 65535.");
  }
  return { ip: input.ip, port: input.port };
}

function createLanClientProxy(options) {
  const userDataPath = path.resolve(options.userDataPath);
  const configPath = path.join(userDataPath, "lan-host.json");
  const allowLoopback = options.allowLoopback === true && process.env.NODE_ENV === "test";
  let localOrigin = options.localOrigin;
  let host = readHostConfig(configPath, allowLoopback);

  function setLocalOrigin(origin) {
    localOrigin = origin;
  }

  async function handleRequest(request, response) {
    let url;
    try {
      url = new URL(request.url || "/", localOrigin || "http://127.0.0.1");
    } catch {
      sendJson(response, 400, { error: "Invalid request URL." });
      return true;
    }

    if (url.pathname === "/desktop/config") {
      if (request.method !== "GET") {
        response.writeHead(405, { Allow: "GET" }).end();
        return true;
      }
      if (!host) {
        sendJson(response, 200, { host: null, connected: false });
        return true;
      }
      try {
        await verifyLanHost(host, DEFAULT_HEALTH_TIMEOUT_MS);
        sendJson(response, 200, { host, connected: true });
      } catch {
        sendJson(response, 200, { host, connected: false });
      }
      return true;
    }

    if (url.pathname === "/desktop/discover") {
      if (request.method !== "GET") {
        response.writeHead(405, { Allow: "GET" }).end();
        return true;
      }
      try {
        const candidates = await discoverLanHosts({
          timeoutMs: options.discoveryTimeoutMs,
          discoveryPort: options.discoveryPort,
          allowLoopback,
          targets: options.discoveryTargets,
        });
        const checkedHosts = await Promise.all(candidates.map(async (candidate) => {
          try {
            await verifyLanHost(candidate, DEFAULT_HEALTH_TIMEOUT_MS);
            return candidate;
          } catch {
            return null;
          }
        }));
        sendJson(response, 200, { hosts: checkedHosts.filter(Boolean) });
      } catch (error) {
        const message = error instanceof Error ? error.message : "LAN Host discovery failed.";
        sendJson(response, 503, { error: message });
      }
      return true;
    }

    if (url.pathname === "/desktop/connect") {
      if (request.method !== "POST") {
        response.writeHead(405, { Allow: "POST" }).end();
        return true;
      }
      if (!isLocalMutation(request, localOrigin)) {
        sendJson(response, 403, { error: "Host settings can only be changed by this Type Tiles client." });
        return true;
      }
      try {
        const body = await readJson(request);
        const candidate = validateLanHost(body, allowLoopback);
        await verifyLanHost(candidate, DEFAULT_HEALTH_TIMEOUT_MS);
        writeHostConfig(configPath, candidate);
        host = candidate;
        response.setHeader("Set-Cookie", `${SESSION_COOKIE}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax`);
        sendJson(response, 200, { host, connected: true });
      } catch (error) {
        const message = error instanceof Error ? error.message : "Unable to connect to the LAN Host.";
        const invalidInput = message === "Invalid Host connection settings."
          || message.startsWith("Enter a private");
        const status = message === "Request body is too large." ? 413
          : invalidInput ? 400
            : error && typeof error === "object" && "code" in error ? 500
              : 502;
        sendJson(response, status, { error: message });
      }
      return true;
    }

    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
      if (!host) {
        response.setHeader("X-TypeTiles-App-Mode", "lan-host");
        sendJson(response, 503, { error: "Connect to a LAN Host before using Type Tiles." });
        return true;
      }
      if (request.headers["x-typetiles-app-mode"] !== "lan-host"
        || request.headers["x-typetiles-request"] !== "1") {
        response.setHeader("X-TypeTiles-App-Mode", "lan-host");
        sendJson(response, 409, { error: "The LAN client request mode is invalid." });
        return true;
      }
      proxyApi(request, response, host, `${url.pathname}${url.search}`);
      return true;
    }

    return false;
  }

  function handleUpgrade(request, socket, head) {
    if (request.url !== "/ws" || !localOrigin || request.headers.origin !== localOrigin) {
      rejectUpgrade(socket, 403, "Forbidden");
      return true;
    }
    if (!host) {
      rejectUpgrade(socket, 503, "LAN Host not configured");
      return true;
    }
    const upstream = net.connect(host.port, host.ip, () => {
      upstream.write(`${request.method} ${request.url} HTTP/${request.httpVersion}\r\n`);
      for (let index = 0; index < request.rawHeaders.length; index += 2) {
        const name = request.rawHeaders[index];
        const value = request.rawHeaders[index + 1];
        if (name.toLowerCase() === "host") {
          upstream.write(`Host: ${formatHost(host)}\r\n`);
        } else if (name.toLowerCase() === "origin") {
          upstream.write(`Origin: ${hostOrigin(host)}\r\n`);
        } else {
          upstream.write(`${name}: ${value}\r\n`);
        }
      }
      upstream.write("\r\n");
      if (head.length) upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
    upstream.on("error", () => rejectUpgrade(socket, 502, "Bad Gateway"));
    socket.on("error", () => upstream.destroy());
    return true;
  }

  return { setLocalOrigin, handleRequest, handleUpgrade };
}

function proxyApi(request, response, host, requestPath) {
  const upstream = http.request({
    hostname: host.ip,
    port: host.port,
    path: requestPath,
    method: request.method,
    headers: {
      ...request.headers,
      host: formatHost(host),
      origin: hostOrigin(host),
    },
    timeout: DEFAULT_HEALTH_TIMEOUT_MS * 4,
  }, (upstreamResponse) => {
    response.writeHead(upstreamResponse.statusCode || 502, upstreamResponse.headers);
    upstreamResponse.pipe(response);
  });
  upstream.on("timeout", () => upstream.destroy(new Error("LAN Host request timed out.")));
  upstream.on("error", (error) => {
    if (!response.headersSent) {
      response.setHeader("X-TypeTiles-App-Mode", "lan-host");
      sendJson(response, 502, { error: error.message || "The selected LAN Host is unavailable." });
    } else {
      response.destroy(error);
    }
  });
  request.pipe(upstream);
}

function verifyLanHost(host, timeoutMs) {
  return new Promise((resolve, reject) => {
    const request = http.get({
      hostname: host.ip,
      port: host.port,
      path: "/health",
      timeout: timeoutMs,
    }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        body += chunk;
        if (body.length > 1_024) response.destroy(new Error("Unexpected health response."));
      });
      response.on("end", () => {
        let payload;
        try { payload = JSON.parse(body); } catch { return reject(new Error("The selected host is not a Type Tiles LAN Host.")); }
        if (response.statusCode !== 200 || payload.status !== "ok"
          || response.headers["x-typetiles-app-mode"] !== "lan-host") {
          return reject(new Error("The selected host is not a healthy Type Tiles LAN Host."));
        }
        resolve();
      });
      response.on("error", reject);
    });
    request.on("timeout", () => request.destroy(new Error("Connection to the LAN Host timed out.")));
    request.on("error", reject);
  });
}

function isLocalMutation(request, localOrigin) {
  return Boolean(localOrigin && request.headers.origin === localOrigin
    && request.headers["x-typetiles-request"] === "1");
}

function readJson(request) {
  return new Promise((resolve, reject) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      body += chunk;
      if (body.length > MAX_CONFIG_BODY) {
        reject(new Error("Request body is too large."));
        request.destroy();
      }
    });
    request.on("end", () => {
      try { resolve(JSON.parse(body)); } catch { reject(new Error("Invalid Host connection settings.")); }
    });
    request.on("error", reject);
  });
}

function readHostConfig(configPath, allowLoopback) {
  let raw;
  try { raw = fs.readFileSync(configPath, "utf8"); }
  catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  try {
    return validateLanHost(JSON.parse(raw), allowLoopback);
  } catch {
    throw new Error("Saved LAN Host settings are invalid. Reconnect to a private IPv4 Host.");
  }
}

function writeHostConfig(configPath, host) {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const temporaryPath = `${configPath}.${process.pid}-${crypto.randomBytes(6).toString("hex")}.tmp`;
  fs.writeFileSync(temporaryPath, `${JSON.stringify(host)}\n`, { flag: "wx", mode: 0o600 });
  try {
    fs.renameSync(temporaryPath, configPath);
  } catch (error) {
    fs.rmSync(temporaryPath, { force: true });
    throw error;
  }
}

function hostOrigin(host) {
  return `http://${formatHost(host)}`;
}

function formatHost(host) {
  return `${host.ip}:${host.port}`;
}

function sendJson(response, status, body) {
  response.writeHead(status, {
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(JSON.stringify(body));
}

function rejectUpgrade(socket, status, message) {
  if (!socket.destroyed) {
    socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
  }
}

module.exports = { createLanClientProxy, isPrivateIPv4, validateLanHost, verifyLanHost };
