"use strict";
// Zugriff auf die Hue Bridge über HTTPS: suchen, koppeln, Entertainment-
// Bereiche lesen, Stream an- und abmelden.

const https = require("https");
const dgram = require("dgram");
const os = require("os");

// Die Bridge weist sich mit einem eigenen Zertifikat aus, das auf ihre
// Seriennummer statt auf ihre IP-Adresse lautet. Geprüft wird es deshalb nicht;
// die Verbindung bleibt im lokalen Netz.
const agent = new https.Agent({ rejectUnauthorized: false, keepAlive: true });

class HueError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function splitHost(host) {
  const m = /^(.+?)(?::(\d+))?$/.exec(String(host).trim());
  return { hostname: m[1], port: m[2] ? Number(m[2]) : 443 };
}

function request(host, method, path, { body, key, timeout = 5000 } = {}) {
  const { hostname, port } = splitHost(host);
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
  const headers = { Accept: "application/json" };
  if (payload) {
    headers["Content-Type"] = "application/json";
    headers["Content-Length"] = payload.length;
  }
  if (key) headers["hue-application-key"] = key;

  return new Promise((resolve, reject) => {
    const req = https.request({ hostname, port, method, path, headers, agent, timeout }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try {
          json = JSON.parse(text);
        } catch (_) {}
        resolve({ status: res.statusCode, headers: res.headers, json, text });
      });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", (err) => {
      reject(new HueError("unreachable", `Die Bridge unter ${hostname} antwortet nicht (${err.code || err.message}).`));
    });
    if (payload) req.write(payload);
    req.end();
  });
}

/** Aufruf der neuen Hue-API (CLIP v2). Liefert das data-Feld. */
async function clip(bridge, method, resource, body) {
  const res = await request(bridge.ip, method, `/clip/v2/resource/${resource}`, { body, key: bridge.username });
  if (res.status === 401 || res.status === 403) {
    throw new HueError("unauthorized", "Die Bridge kennt dieses Gerät nicht mehr. Koppel sie bitte neu.");
  }
  const errors = (res.json && res.json.errors) || [];
  if (res.status >= 400 || errors.length) {
    const detail = errors.map((e) => e.description).join("; ") || `HTTP ${res.status}`;
    throw new HueError("bridge", `Die Bridge meldet einen Fehler: ${detail}`);
  }
  return (res.json && res.json.data) || [];
}

/** Liest Name und Kennung einer Bridge. Geht ohne Kopplung. */
async function probe(ip) {
  const res = await request(ip, "GET", "/api/0/config", { timeout: 2500 });
  const c = res.json;
  if (!c || !c.bridgeid) throw new HueError("not_a_bridge", `Unter ${ip} antwortet keine Hue Bridge.`);
  return { ip, id: String(c.bridgeid).toLowerCase(), name: c.name || "Hue Bridge", model: c.modelid || "" };
}

/**
 * Koppelt mit der Bridge. Dafür muss kurz vorher die Taste auf der Bridge
 * gedrückt worden sein.
 */
async function pair(ip) {
  const info = await probe(ip);
  const instance = os.hostname().replace(/[^A-Za-z0-9_-]/g, "").slice(0, 19) || "pi";
  const res = await request(ip, "POST", "/api", {
    body: { devicetype: `sacn2hue#${instance}`, generateclientkey: true },
  });
  const entry = Array.isArray(res.json) ? res.json[0] : null;
  if (entry && entry.error) {
    if (entry.error.type === 101) {
      throw new HueError("link_button", "Die Taste auf der Bridge wurde noch nicht gedrückt.");
    }
    throw new HueError("bridge", `Die Bridge lehnt die Kopplung ab: ${entry.error.description}`);
  }
  if (!entry || !entry.success || !entry.success.username || !entry.success.clientkey) {
    throw new HueError("bridge", "Die Bridge hat keinen Schlüssel für Entertainment herausgegeben.");
  }
  const { username, clientkey } = entry.success;

  // Die Anwendungs-ID ist die Kennung, mit der sich der Stream anmeldet.
  const auth = await request(ip, "GET", "/auth/v1", { key: username });
  const appId = auth.headers["hue-application-id"];
  if (!appId) throw new HueError("bridge", "Die Bridge hat keine Anwendungs-ID geliefert.");

  return { ...info, username, clientkey, appId };
}

/** Liest alle Entertainment-Bereiche samt Lampennamen. */
async function getAreas(bridge) {
  const [configs, services, devices] = await Promise.all([
    clip(bridge, "GET", "entertainment_configuration"),
    clip(bridge, "GET", "entertainment"),
    clip(bridge, "GET", "device"),
  ]);
  const serviceById = new Map(services.map((s) => [s.id, s]));
  const deviceById = new Map(devices.map((d) => [d.id, d]));

  return configs.map((cfg) => {
    const channels = [...(cfg.channels || [])].sort((a, b) => a.channel_id - b.channel_id);

    // Lampen mit mehreren Abschnitten (Gradient-Strips) belegen mehrere Kanäle.
    const perService = new Map();
    for (const ch of channels) {
      const rid = ch.members && ch.members[0] && ch.members[0].service.rid;
      if (rid) perService.set(rid, (perService.get(rid) || 0) + 1);
    }
    const counter = new Map();

    return {
      id: cfg.id,
      name: (cfg.metadata && cfg.metadata.name) || cfg.name || "Entertainment-Bereich",
      channels: channels.map((ch) => {
        const member = ch.members && ch.members[0];
        const rid = member && member.service.rid;
        const service = rid && serviceById.get(rid);
        const device = service && service.owner && deviceById.get(service.owner.rid);
        let name = (device && device.metadata && device.metadata.name) || `Kanal ${ch.channel_id}`;
        if (rid && perService.get(rid) > 1) {
          const n = (counter.get(rid) || 0) + 1;
          counter.set(rid, n);
          name += ` (Abschnitt ${n})`;
        }
        return {
          id: ch.channel_id,
          key: rid ? `${rid}:${member.index || 0}` : `${cfg.id}:${ch.channel_id}`,
          name,
          deviceId: device ? device.id : null,
        };
      }),
    };
  });
}

async function getAreaStatus(bridge, areaId) {
  const data = await clip(bridge, "GET", `entertainment_configuration/${areaId}`);
  return data[0] ? data[0].status : null;
}

function startStream(bridge, areaId) {
  return clip(bridge, "PUT", `entertainment_configuration/${areaId}`, { action: "start" });
}

function stopStream(bridge, areaId) {
  return clip(bridge, "PUT", `entertainment_configuration/${areaId}`, { action: "stop" });
}

/** Lässt eine Lampe über die Bridge kurz blinken. */
function identify(bridge, deviceId) {
  return clip(bridge, "PUT", `device/${deviceId}`, { identify: { action: "identify" } });
}

// ---------------------------------------------------------------- Bridge-Suche

function mdnsQuery() {
  const labels = ["_hue", "_tcp", "local"];
  const parts = [Buffer.from([0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0])];
  for (const l of labels) parts.push(Buffer.from([l.length]), Buffer.from(l, "ascii"));
  // PTR-Anfrage. Weil sie nicht von Port 5353 kommt, antworten die Geräte
  // direkt an den Absender (RFC 6762, Abschnitt 6.7).
  parts.push(Buffer.from([0, 0x00, 0x0c, 0x00, 0x01]));
  return Buffer.concat(parts);
}

/** Fragt per mDNS nach Hue Bridges und sammelt die Absender der Antworten. */
function mdnsSearch(waitMs = 1500) {
  return new Promise((resolve) => {
    const found = new Set();
    const sockets = [];
    const query = mdnsQuery();
    const addresses = [];
    for (const list of Object.values(os.networkInterfaces())) {
      for (const info of list || []) if (info.family === "IPv4" && !info.internal) addresses.push(info.address);
    }

    const onMessage = (msg, rinfo) => {
      const isResponse = msg.length > 12 && (msg[2] & 0x80) !== 0;
      if (isResponse && msg.includes("_hue")) found.add(rinfo.address);
    };

    for (const address of addresses) {
      const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
      sockets.push(socket);
      socket.on("error", () => {});
      socket.on("message", onMessage);
      socket.bind(0, address, () => {
        try {
          socket.setMulticastInterface(address);
          socket.setMulticastTTL(255);
          socket.send(query, 5353, "224.0.0.251");
          setTimeout(() => {
            try {
              socket.send(query, 5353, "224.0.0.251");
            } catch (_) {}
          }, 400);
        } catch (_) {}
      });
    }

    setTimeout(() => {
      for (const s of sockets) {
        try {
          s.close();
        } catch (_) {}
      }
      resolve([...found]);
    }, waitMs);
  });
}

/** Fragt den Hue-Suchdienst im Internet. Braucht eine Internetverbindung. */
function cloudSearch() {
  return new Promise((resolve) => {
    const req = https.get("https://discovery.meethue.com/", { timeout: 3000 }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        try {
          const list = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          resolve(list.map((b) => b.internalipaddress).filter(Boolean));
        } catch (_) {
          resolve([]);
        }
      });
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve([]));
  });
}

/** Sucht Bridges im lokalen Netz und fragt Namen und Kennung ab. */
async function discover() {
  const [local, cloud] = await Promise.all([mdnsSearch(), cloudSearch()]);
  const candidates = [...new Set([...local, ...cloud])];
  const results = await Promise.all(candidates.map((ip) => probe(ip).catch(() => null)));
  const byId = new Map();
  for (const b of results) if (b && !byId.has(b.id)) byId.set(b.id, b);
  return [...byId.values()];
}

module.exports = {
  HueError,
  request,
  probe,
  pair,
  getAreas,
  getAreaStatus,
  startStream,
  stopStream,
  identify,
  discover,
};
