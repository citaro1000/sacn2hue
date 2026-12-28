#!/usr/bin/env node
"use strict";
// Simulierte Hue Bridge zum Ausprobieren ohne Hardware.
// Spricht die nötigen Teile der Hue-API über HTTPS und nimmt den
// Entertainment-Stream über DTLS an (dafür wird das Programm "openssl" benutzt).
//
//   node tools/mock-bridge.js            HTTPS auf Port 8443, DTLS auf 2100
//   node tools/mock-bridge.js --port 9443
//
// In der Weboberfläche dann als Bridge-Adresse 127.0.0.1:8443 eintragen.

const https = require("https");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync, spawn } = require("child_process");

const args = process.argv.slice(2);
const argValue = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const PORT = Number(argValue("--port", 8443));
const DTLS_PORT = Number(argValue("--dtls-port", 2100));
const QUIET = args.includes("--quiet");

const USERNAME = "mockuser0000000000000000000000000000000000";
const CLIENTKEY = "0123456789ABCDEF0123456789ABCDEF";
const APP_ID = "0a1b2c3d-0000-4000-8000-00000000abcd";

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

// Lampen: [Name, Anzahl Abschnitte]
const LAMPS = [
  ["Spot links", 1],
  ["Spot rechts", 1],
  ["Rückwand Strip", 3],
  ["Stehlampe", 1],
  ["Bar Pendel", 1],
  ["Bar Regal", 1],
];
const devices = LAMPS.map(([name], i) => ({
  id: uuid(100 + i),
  type: "device",
  metadata: { name, archetype: "sultan_bulb" },
  services: [{ rid: uuid(200 + i), rtype: "entertainment" }],
}));
const services = LAMPS.map(([, segments], i) => ({
  id: uuid(200 + i),
  type: "entertainment",
  owner: { rid: uuid(100 + i), rtype: "device" },
  renderer: true,
  segments: { configurable: false, max_segments: segments },
}));

function makeArea(n, name, lampIndexes) {
  const channels = [];
  for (const i of lampIndexes) {
    for (let s = 0; s < LAMPS[i][1]; s++) {
      channels.push({
        channel_id: channels.length,
        position: { x: 0, y: 0, z: 0 },
        members: [{ service: { rid: uuid(200 + i), rtype: "entertainment" }, index: s }],
      });
    }
  }
  return {
    id: uuid(300 + n),
    type: "entertainment_configuration",
    metadata: { name },
    configuration_type: "screen",
    status: "inactive",
    channels,
  };
}
const areas = [makeArea(1, "Bühne", [0, 1, 2, 3]), makeArea(2, "Bar", [4, 5])];

// Räume und Szenen, wie die Hue-App sie anlegt
const rooms = [
  { id: uuid(400), type: "room", metadata: { name: "Bühne", archetype: "other" } },
  { id: uuid(401), type: "room", metadata: { name: "Bar", archetype: "bar" } },
];
const zones = [{ id: uuid(410), type: "zone", metadata: { name: "Ganzes Haus", archetype: "home" } }];
const scenes = [
  ["Saallicht", 400],
  ["Putzlicht", 400],
  ["Gedimmt", 401],
  ["Alles aus", 410],
].map(([name, group], i) => ({
  id: uuid(500 + i),
  type: "scene",
  metadata: { name },
  group: { rid: uuid(group), rtype: group === 410 ? "zone" : "room" },
  status: { active: "inactive" },
}));

// ------------------------------------------------------------ DTLS-Empfang

let dtlsServer = null;
let frames = 0;
let lastFrame = null;
const lit = new Map(); // Kanal -> leuchtet gerade
const flashes = new Map(); // Kanal -> Blitze in dieser Sekunde

function startDtls() {
  if (dtlsServer) return;
  dtlsServer = spawn(
    "openssl",
    ["s_server", "-dtls1_2", "-accept", String(DTLS_PORT), "-nocert", "-quiet",
      "-psk", CLIENTKEY, "-psk_identity", APP_ID, "-cipher", "PSK-AES128-GCM-SHA256"],
    { stdio: ["pipe", "pipe", "ignore"] } // stdin offen halten, sonst beendet sich openssl sofort
  );
  let pending = Buffer.alloc(0);
  dtlsServer.stdout.on("data", (chunk) => {
    pending = Buffer.concat([pending, chunk]);
    let start = pending.indexOf("HueStream");
    while (start >= 0) {
      const next = pending.indexOf("HueStream", start + 9);
      if (next < 0) {
        // Letzte Nachricht: vollständig, wenn die Länge zum Format passt.
        const rest = pending.length - start;
        if (rest >= 52 && (rest - 52) % 7 === 0) {
          handleFrame(pending.subarray(start));
          pending = Buffer.alloc(0);
        } else {
          pending = pending.subarray(start);
        }
        return;
      }
      handleFrame(pending.subarray(start, next));
      start = next;
    }
  });
  dtlsServer.on("exit", () => {
    dtlsServer = null;
  });
}

function stopDtls() {
  if (dtlsServer) dtlsServer.kill();
  dtlsServer = null;
}

function handleFrame(buf) {
  if (buf.length < 52 || buf[9] !== 2) return;
  const channels = [];
  for (let o = 52; o + 7 <= buf.length; o += 7) {
    channels.push({ id: buf[o], r: buf.readUInt16BE(o + 1), g: buf.readUInt16BE(o + 3), b: buf.readUInt16BE(o + 5) });
  }
  for (const c of channels) {
    const on = c.r + c.g + c.b > 0;
    if (on && lit.get(c.id) === false) flashes.set(c.id, (flashes.get(c.id) || 0) + 1);
    lit.set(c.id, on);
  }
  frames += 1;
  lastFrame = { area: buf.toString("ascii", 16, 52), channels };
}

if (!QUIET) {
  setInterval(() => {
    if (frames === 0) return;
    const text = lastFrame.channels
      .map((c) => {
        const n = flashes.get(c.id) || 0;
        const values = [c.r, c.g, c.b].map((v) => Math.round(v / 257)).join("/");
        // Wer mehrmals pro Sekunde aus dem Dunkeln aufleuchtet, strobt.
        return n >= 2 ? `${c.id}:Strobe ${n}/s` : `${c.id}:${values}`;
      })
      .join("  ");
    console.log(`${String(frames).padStart(3)} Nachrichten/s  ${text}`);
    frames = 0;
    flashes.clear();
  }, 1000);
}

// ------------------------------------------------------------------- HTTPS

function certificate() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mock-bridge-"));
  const key = path.join(dir, "key.pem");
  const cert = path.join(dir, "cert.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert,
    "-days", "30", "-subj", "/CN=mock-bridge"], { stdio: "ignore" });
  return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
}

let buttonPressedUntil = 0;

function reply(res, status, data, headers = {}) {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(data));
}

const server = https.createServer(certificate(), (req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    let body = {};
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    } catch (_) {}
    const url = req.url.split("?")[0];
    const authed = req.headers["hue-application-key"] === USERNAME;

    if (req.method === "GET" && url === "/api/0/config") {
      return reply(res, 200, { name: "Simulierte Bridge", bridgeid: "001788FFFE0MOCK0", modelid: "BSB002", apiversion: "1.70.0" });
    }
    if (req.method === "POST" && url === "/api") {
      if (Date.now() > buttonPressedUntil) {
        // Wie bei der echten Bridge: erst Taste drücken. Hier drückt sie sich
        // drei Sekunden nach dem ersten Versuch von selbst.
        setTimeout(() => {
          buttonPressedUntil = Date.now() + 30000;
          console.log("Taste gedrückt (simuliert).");
        }, 3000);
        return reply(res, 200, [{ error: { type: 101, address: "", description: "link button not pressed" } }]);
      }
      console.log("Gekoppelt mit", body.devicetype);
      return reply(res, 200, [{ success: { username: USERNAME, clientkey: CLIENTKEY } }]);
    }
    if (!authed) return reply(res, 403, { errors: [{ description: "unauthorized user" }], data: [] });

    if (req.method === "GET" && url === "/auth/v1") return reply(res, 200, {}, { "hue-application-id": APP_ID });

    const base = "/clip/v2/resource/";
    if (!url.startsWith(base)) return reply(res, 404, { errors: [{ description: "not found" }], data: [] });
    const [type, id] = url.slice(base.length).split("/");

    if (req.method === "GET") {
      const all = { entertainment_configuration: areas, entertainment: services, device: devices, scene: scenes, room: rooms, zone: zones }[type];
      if (!all) return reply(res, 404, { errors: [{ description: "not found" }], data: [] });
      return reply(res, 200, { errors: [], data: id ? all.filter((x) => x.id === id) : all });
    }
    if (req.method === "PUT" && type === "entertainment_configuration") {
      const area = areas.find((a) => a.id === id);
      if (!area) return reply(res, 404, { errors: [{ description: "not found" }], data: [] });
      if (body.action === "start") {
        for (const a of areas) a.status = "inactive";
        area.status = "active";
        const fresh = !dtlsServer;
        startDtls();
        console.log(`Stream angemeldet für „${area.metadata.name}“.`);
        // openssl braucht einen Moment, bis es Verbindungen annimmt.
        if (fresh) return setTimeout(() => reply(res, 200, { errors: [], data: [{ rid: id, rtype: type }] }), 400);
      } else if (body.action === "stop") {
        area.status = "inactive";
        stopDtls();
        console.log(`Stream abgemeldet für „${area.metadata.name}“. Lampen sind wieder frei.`);
      }
      return reply(res, 200, { errors: [], data: [{ rid: id, rtype: type }] });
    }
    if (req.method === "PUT" && type === "scene") {
      const scene = scenes.find((s) => s.id === id);
      if (!scene) return reply(res, 404, { errors: [{ description: "not found" }], data: [] });
      if (!body.recall || !["active", "dynamic_palette", "static"].includes(body.recall.action)) {
        return reply(res, 400, { errors: [{ description: "error: 'json-schema validation', keyword: 'enum'" }], data: [] });
      }
      const streaming = areas.some((a) => a.status === "active");
      console.log(`Szene ausgelöst: ${scene.metadata.name}${streaming ? " (während ein Stream läuft)" : ""}`);
      return reply(res, 200, { errors: [], data: [{ rid: id, rtype: type }] });
    }
    if (req.method === "PUT" && type === "device" && body.identify) {
      const device = devices.find((d) => d.id === id);
      console.log(`Blinken: ${device ? device.metadata.name : id}`);
      return reply(res, 200, { errors: [], data: [{ rid: id, rtype: type }] });
    }
    reply(res, 404, { errors: [{ description: "not found" }], data: [] });
  });
});

server.listen(PORT, () => {
  console.log(`Simulierte Bridge läuft. Adresse für die Weboberfläche: 127.0.0.1:${PORT}`);
  if (DTLS_PORT !== 2100) console.log(`sacn2hue dafür mit HUE_DTLS_PORT=${DTLS_PORT} starten.`);
});

function quit() {
  stopDtls();
  process.exit(0);
}
process.on("SIGINT", quit);
process.on("SIGTERM", quit);
