const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { once } = require("node:events");
const { test } = require("node:test");
const { WebSocket, WebSocketServer } = require("ws");
const { closeLanDiscoveryServer, startLanDiscoveryServer } = require("./lanDiscovery.cjs");
const { createLanClientProxy, isPrivateIPv4, validateLanHost, verifyLanHost } = require("./lanClientProxy.cjs");

test("LAN clients validate and share a Host without creating local databases", { timeout: 15_000 }, async () => {
  const previousNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = "test";
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "typetiles-lan-client-"));
  const websocketServer = new WebSocketServer({ noServer: true });
  let observedWebSocketOrigin = "";
  const hostServer = http.createServer((request, response) => {
    if (request.url === "/health") {
      response.writeHead(200, {
        "Content-Type": "application/json",
        "X-TypeTiles-App-Mode": "lan-host",
      });
      response.end(JSON.stringify({ status: "ok" }));
      return;
    }
    if (request.url === "/api/ping") {
      response.writeHead(200, {
        "Content-Type": "application/json",
        "X-TypeTiles-App-Mode": "lan-host",
      });
      response.end(JSON.stringify({ origin: request.headers.origin }));
      return;
    }
    response.writeHead(404).end();
  });
  hostServer.on("upgrade", (request, socket, head) => {
    observedWebSocketOrigin = request.headers.origin;
    websocketServer.handleUpgrade(request, socket, head, (websocket) => {
      websocket.send("host-websocket");
    });
  });

  const clients = [];
  let hostPort;
  try {
    hostServer.listen(0, "127.0.0.1");
    await once(hostServer, "listening");
    hostPort = hostServer.address().port;

    for (const role of ["admin", "student"]) {
      const proxy = createLanClientProxy({
        userDataPath: path.join(directory, role),
        allowLoopback: true,
      });
      const server = http.createServer((request, response) => {
        void proxy.handleRequest(request, response).then((handled) => {
          if (!handled) response.writeHead(404).end();
        }).catch((error) => {
          response.writeHead(500).end(error.message);
        });
      });
      server.on("upgrade", (request, socket, head) => proxy.handleUpgrade(request, socket, head));
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const port = server.address().port;
      const localOrigin = `http://127.0.0.1:${port}`;
      proxy.setLocalOrigin(localOrigin);
      clients.push({ proxy, server, origin: localOrigin, dataPath: path.join(directory, role) });
    }

    assert.equal(isPrivateIPv4("192.168.10.2"), true);
    assert.equal(isPrivateIPv4("192.168.10.255"), true);
    assert.equal(isPrivateIPv4("8.8.8.8"), false);
    assert.throws(() => validateLanHost({ ip: "8.8.8.8", port: hostPort }, true));

    for (const client of clients) {
      const connectResponse = await fetch(`${client.origin}/desktop/connect`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Origin": client.origin,
          "X-TypeTiles-Request": "1",
        },
        body: JSON.stringify({ ip: "127.0.0.1", port: hostPort }),
      });
      assert.equal(connectResponse.status, 200);
      assert.equal((await connectResponse.json()).connected, true);

      const apiResponse = await fetch(`${client.origin}/api/ping`, {
        headers: {
          "Origin": client.origin,
          "X-TypeTiles-App-Mode": "lan-host",
          "X-TypeTiles-Request": "1",
        },
      });
      assert.equal(apiResponse.status, 200);
      assert.deepEqual(await apiResponse.json(), { origin: `http://127.0.0.1:${hostPort}` });

      const files = fs.readdirSync(client.dataPath);
      assert.deepEqual(files, ["lan-host.json"]);
      assert.equal(files.some((file) => file.endsWith(".sqlite") || file.endsWith(".db")), false);
    }

    const client = clients[0];
    const websocket = new WebSocket(`${client.origin.replace("http:", "ws:")}/ws`, {
      origin: client.origin,
    });
    const [message] = await once(websocket, "message");
    assert.equal(message.toString(), "host-websocket");
    assert.equal(observedWebSocketOrigin, `http://127.0.0.1:${hostPort}`);
    websocket.close();
  } finally {
    for (const client of clients) {
      client.server.close();
      client.server.closeAllConnections();
    }
    websocketServer.close();
    hostServer.close();
    hostServer.closeAllConnections();
    fs.rmSync(directory, { recursive: true, force: true });
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
  }
});

test("connection validation rejects services that are not LAN Hosts", { timeout: 5_000 }, async () => {
  const server = http.createServer((_request, response) => {
    response.writeHead(200, {
      "Content-Type": "application/json",
      "X-TypeTiles-App-Mode": "online",
    });
    response.end(JSON.stringify({ status: "ok" }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    await assert.rejects(
      verifyLanHost({ ip: "127.0.0.1", port: server.address().port }, 1_000),
      /not a healthy Type Tiles LAN Host/,
    );
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

test("LAN client discovers and health-checks compatible Hosts before returning them", { timeout: 5_000 }, async () => {
  const previousNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = "test";
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "typetiles-lan-discovery-"));
  const hostServer = http.createServer((_request, response) => {
    response.writeHead(200, {
      "Content-Type": "application/json",
      "X-TypeTiles-App-Mode": "lan-host",
    });
    response.end(JSON.stringify({ status: "ok" }));
  });
  let discoveryServer;
  let clientServer;
  try {
    hostServer.listen(0, "127.0.0.1");
    await once(hostServer, "listening");
    discoveryServer = await startLanDiscoveryServer({
      httpPort: hostServer.address().port,
      discoveryPort: 0,
      bindAddress: "127.0.0.1",
      allowLoopback: true,
    });

    const proxy = createLanClientProxy({
      userDataPath: path.join(directory, "admin"),
      allowLoopback: true,
      discoveryTargets: ["127.0.0.1"],
      discoveryPort: discoveryServer.address().port,
      discoveryTimeoutMs: 100,
    });
    clientServer = http.createServer((request, response) => {
      void proxy.handleRequest(request, response).then((handled) => {
        if (!handled) response.writeHead(404).end();
      });
    });
    clientServer.listen(0, "127.0.0.1");
    await once(clientServer, "listening");
    const origin = `http://127.0.0.1:${clientServer.address().port}`;
    proxy.setLocalOrigin(origin);

    const response = await fetch(`${origin}/desktop/discover`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      hosts: [{ ip: "127.0.0.1", port: hostServer.address().port }],
    });
  } finally {
    if (clientServer) {
      clientServer.close();
      clientServer.closeAllConnections();
    }
    if (discoveryServer) await closeLanDiscoveryServer(discoveryServer);
    hostServer.close();
    hostServer.closeAllConnections();
    fs.rmSync(directory, { recursive: true, force: true });
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
  }
});
