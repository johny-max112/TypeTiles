const dgram = require("node:dgram");
const os = require("node:os");
const net = require("node:net");

const DISCOVERY_SERVICE = "typetiles-lan-host";
const DISCOVERY_VERSION = 1;
const DEFAULT_DISCOVERY_PORT = 4175;
const MAX_DISCOVERY_TARGETS = 16;
const MAX_DISCOVERY_HOSTS = 16;

function isPrivateIPv4(value, allowLoopback = false) {
  if (typeof value !== "string" || net.isIP(value) !== 4) return false;
  const [a, b] = value.split(".").map(Number);
  if (allowLoopback && a === 127) return true;
  return a === 10
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168);
}

function isDiscoveryRequest(message) {
  try {
    const request = JSON.parse(message.toString("utf8"));
    return request.service === DISCOVERY_SERVICE
      && request.version === DISCOVERY_VERSION
      && request.type === "discover";
  } catch {
    return false;
  }
}

function startLanDiscoveryServer({
  httpPort,
  discoveryPort = DEFAULT_DISCOVERY_PORT,
  bindAddress = "0.0.0.0",
  allowLoopback = false,
}) {
  if (!Number.isInteger(httpPort) || httpPort < 1024 || httpPort > 65535) {
    return Promise.reject(new Error("LAN Host HTTP port is invalid."));
  }
  if (!Number.isInteger(discoveryPort) || discoveryPort < 0 || discoveryPort > 65535) {
    return Promise.reject(new Error("LAN discovery port is invalid."));
  }

  const socket = dgram.createSocket("udp4");
  socket.on("message", (message, remote) => {
    if (message.length > 512
      || !isDiscoveryRequest(message)
      || !isPrivateIPv4(remote.address, allowLoopback)) return;
    const advertisement = Buffer.from(JSON.stringify({
      service: DISCOVERY_SERVICE,
      version: DISCOVERY_VERSION,
      type: "host",
      available: true,
      port: httpPort,
    }));
    socket.send(advertisement, remote.port, remote.address, (error) => {
      if (error) console.error("Could not reply to a LAN discovery request:", error.message);
    });
  });

  return new Promise((resolve, reject) => {
    const onInitialError = (error) => {
      socket.removeListener("error", onInitialError);
      socket.close();
      reject(error);
    };
    socket.once("error", onInitialError);
    socket.bind(discoveryPort, bindAddress, () => {
      socket.removeListener("error", onInitialError);
      socket.on("error", (error) => console.error("LAN discovery socket error:", error.message));
      resolve(socket);
    });
  });
}

function closeLanDiscoveryServer(socket) {
  if (!socket) return Promise.resolve();
  return new Promise((resolve) => socket.close(resolve));
}

function getBroadcastAddresses(interfaces = os.networkInterfaces()) {
  const targets = new Set(["255.255.255.255"]);
  for (const addresses of Object.values(interfaces)) {
    for (const address of addresses || []) {
      if ((address.family !== "IPv4" && address.family !== 4)
        || address.internal
        || !isPrivateIPv4(address.address)) continue;
      const broadcast = getBroadcastAddress(address.address, address.netmask);
      if (broadcast) targets.add(broadcast);
    }
  }
  return [...targets].slice(0, MAX_DISCOVERY_TARGETS);
}

function getBroadcastAddress(address, netmask) {
  if (net.isIP(address) !== 4 || net.isIP(netmask) !== 4) return null;
  const ipNumber = ipv4ToNumber(address);
  const maskNumber = ipv4ToNumber(netmask);
  const broadcastNumber = (ipNumber | (~maskNumber >>> 0)) >>> 0;
  return numberToIPv4(broadcastNumber);
}

function ipv4ToNumber(value) {
  return value.split(".").map(Number).reduce((result, part) => ((result << 8) | part) >>> 0, 0);
}

function numberToIPv4(value) {
  return [24, 16, 8, 0].map((shift) => (value >>> shift) & 255).join(".");
}

function discoverLanHosts({
  timeoutMs = 2_500,
  discoveryPort = DEFAULT_DISCOVERY_PORT,
  allowLoopback = false,
  targets = getBroadcastAddresses(),
} = {}) {
  if (!Number.isInteger(discoveryPort) || discoveryPort < 1 || discoveryPort > 65535) {
    return Promise.reject(new Error("LAN discovery port is invalid."));
  }
  const discoveryTimeout = Number.isInteger(timeoutMs) ? Math.min(Math.max(timeoutMs, 50), 5_000) : 2_500;
  const destinationTargets = [...new Set(targets)].slice(0, MAX_DISCOVERY_TARGETS);
  const query = Buffer.from(JSON.stringify({
    service: DISCOVERY_SERVICE,
    version: DISCOVERY_VERSION,
    type: "discover",
  }));
  const socket = dgram.createSocket("udp4");
  const hosts = new Map();

  return new Promise((resolve, reject) => {
    let settled = false;
    let timer;

    const finish = (error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      socket.close();
      if (error) reject(error);
      else resolve([...hosts.values()]);
    };

    socket.on("error", (error) => finish(error));
    socket.on("message", (message, remote) => {
      if (!isPrivateIPv4(remote.address, allowLoopback) || message.length > 512) return;
      let response;
      try { response = JSON.parse(message.toString("utf8")); } catch { return; }
      if (response.service !== DISCOVERY_SERVICE
        || response.version !== DISCOVERY_VERSION
        || response.type !== "host"
        || response.available !== true
        || !Number.isInteger(response.port)
        || response.port < 1024
        || response.port > 65535) return;
      const host = { ip: remote.address, port: response.port };
      hosts.set(`${host.ip}:${host.port}`, host);
      if (hosts.size >= MAX_DISCOVERY_HOSTS) finish();
    });

    socket.bind(0, "0.0.0.0", () => {
      try {
        socket.setBroadcast(true);
      } catch (error) {
        finish(error);
        return;
      }

      let completedSends = 0;
      let successfulSends = 0;
      if (destinationTargets.length === 0) {
        finish();
        return;
      }
      for (const target of destinationTargets) {
        socket.send(query, 0, query.length, discoveryPort, target, (error) => {
          if (!error) successfulSends += 1;
          completedSends += 1;
          if (completedSends === destinationTargets.length && successfulSends === 0) {
            finish(new Error("Could not send LAN discovery requests. Check this computer's network connection."));
          }
        });
      }
      timer = setTimeout(() => finish(), discoveryTimeout);
    });
  });
}

module.exports = {
  DEFAULT_DISCOVERY_PORT,
  DISCOVERY_SERVICE,
  DISCOVERY_VERSION,
  closeLanDiscoveryServer,
  discoverLanHosts,
  getBroadcastAddresses,
  isDiscoveryRequest,
  startLanDiscoveryServer,
};
