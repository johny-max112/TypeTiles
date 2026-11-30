const assert = require("node:assert/strict");
const dgram = require("node:dgram");
const { once } = require("node:events");
const { test } = require("node:test");
const {
  closeLanDiscoveryServer,
  discoverLanHosts,
  getBroadcastAddresses,
  isDiscoveryRequest,
  startLanDiscoveryServer,
} = require("./lanDiscovery.cjs");

test("LAN discovery calculates private subnet broadcasts and ignores non-private interfaces", () => {
  const targets = getBroadcastAddresses({
    ethernet: [
      { address: "192.168.10.24", netmask: "255.255.255.0", family: "IPv4", internal: false },
      { address: "10.20.30.40", netmask: "255.255.0.0", family: "IPv4", internal: false },
      { address: "8.8.8.8", netmask: "255.255.255.0", family: "IPv4", internal: false },
      { address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4", internal: true },
    ],
  });

  assert.deepEqual(targets, ["255.255.255.255", "192.168.10.255", "10.20.255.255"]);
});

test("LAN Host answers versioned discovery requests without including secrets", { timeout: 5_000 }, async () => {
  const server = await startLanDiscoveryServer({
    httpPort: 4173,
    discoveryPort: 0,
    bindAddress: "127.0.0.1",
    allowLoopback: true,
  });

  try {
    const hosts = await discoverLanHosts({
      timeoutMs: 100,
      discoveryPort: server.address().port,
      allowLoopback: true,
      targets: ["127.0.0.1"],
    });

    assert.deepEqual(hosts, [{ ip: "127.0.0.1", port: 4173 }]);
    assert.equal(isDiscoveryRequest(Buffer.from(JSON.stringify({
      service: "typetiles-lan-host",
      version: 1,
      type: "discover",
    }))), true);
    assert.equal(isDiscoveryRequest(Buffer.from(JSON.stringify({
      service: "unrelated-service",
      version: 1,
      type: "discover",
    }))), false);
  } finally {
    await closeLanDiscoveryServer(server);
  }
});

test("LAN discovery returns multiple compatible Hosts for user selection", { timeout: 5_000 }, async () => {
  const responder = dgram.createSocket("udp4");
  responder.on("message", (message, remote) => {
    if (!isDiscoveryRequest(message)) return;
    for (const port of [4173, 4183]) {
      responder.send(Buffer.from(JSON.stringify({
        service: "typetiles-lan-host",
        version: 1,
        type: "host",
        available: true,
        port,
      })), remote.port, remote.address);
    }
  });
  responder.bind(0, "127.0.0.1");
  await once(responder, "listening");

  try {
    const hosts = await discoverLanHosts({
      timeoutMs: 100,
      discoveryPort: responder.address().port,
      allowLoopback: true,
      targets: ["127.0.0.1"],
    });
    assert.deepEqual(hosts.sort((first, second) => first.port - second.port), [
      { ip: "127.0.0.1", port: 4173 },
      { ip: "127.0.0.1", port: 4183 },
    ]);
  } finally {
    await new Promise((resolve) => responder.close(resolve));
  }
});

test("LAN discovery times out cleanly when no Host responds", { timeout: 5_000 }, async () => {
  const reservation = dgram.createSocket("udp4");
  reservation.bind(0, "127.0.0.1");
  await once(reservation, "listening");
  const unusedPort = reservation.address().port;
  await new Promise((resolve) => reservation.close(resolve));

  const hosts = await discoverLanHosts({
    timeoutMs: 50,
    discoveryPort: unusedPort,
    allowLoopback: true,
    targets: ["127.0.0.1"],
  });
  assert.deepEqual(hosts, []);
});
