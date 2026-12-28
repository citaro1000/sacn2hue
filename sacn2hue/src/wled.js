"use strict";
// WLED-Geräte: lesen, in Gruppen teilen und in Echtzeit ansteuern.
//
// Gelesen wird über die JSON-Schnittstelle von WLED (LED-Anzahl, Segmente).
// Gesendet wird über "UDP Realtime" im Format DNRGB: WLED zeigt die Daten an,
// solange sie kommen, und kehrt danach von selbst zu seinem eigenen Zustand zurück.

const http = require("http");
const dgram = require("dgram");
const crypto = require("crypto");
const { mdnsSearch } = require("./mdns");

const DEFAULT_UDP_PORT = 21324;
// DNRGB fasst 489 LEDs je Paket. Längere Strips bekommen mehrere Pakete.
const LEDS_PER_PACKET = 489;
// So viele Sekunden nach dem letzten Paket gibt WLED den Strip wieder frei.
const REALTIME_TIMEOUT_S = 2;
const MAX_GROUPS = 100;
const MAX_LEDS = 10000;

class WledError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function splitHost(host) {
  const m = /^(.+?)(?::(\d+))?$/.exec(String(host).trim());
  return { hostname: m[1], port: m[2] ? Number(m[2]) : 80 };
}

function getJson(host, path, timeout = 2500) {
  const { hostname, port } = splitHost(host);
  return new Promise((resolve, reject) => {
    const fail = () => reject(new WledError("unreachable", `Unter ${host} antwortet kein WLED-Gerät.`));
    const req = http.get({ hostname, port, path, timeout, headers: { Accept: "application/json" } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch (_) {
          fail();
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", fail);
  });
}

/**
 * Liest Name, LED-Anzahl und Segmente eines WLED-Geräts.
 * @param {string} host Adresse, optional mit Port der Weboberfläche
 */
async function probe(host) {
  const info = await getJson(host, "/json/info");
  const count = info && info.leds && Number(info.leds.count);
  if (!Number.isInteger(count) || count < 1) {
    throw new WledError("not_wled", `Unter ${host} antwortet kein WLED-Gerät.`);
  }
  if (count > MAX_LEDS) {
    throw new WledError("too_many_leds", `Das Gerät meldet ${count} LEDs. Mehr als ${MAX_LEDS} gehen nicht.`);
  }

  let segments = [];
  try {
    const state = await getJson(host, "/json/state");
    segments = (Array.isArray(state.seg) ? state.seg : [])
      .map((seg, i) => ({
        start: Number(seg.start),
        stop: Number(seg.stop),
        name: typeof seg.n === "string" && seg.n.trim() ? seg.n.trim().slice(0, 40) : `Segment ${Number.isInteger(seg.id) ? seg.id : i}`,
      }))
      .filter((s) => Number.isInteger(s.start) && Number.isInteger(s.stop) && s.stop > s.start);
  } catch (_) {
    // Ohne Segmente geht es auch: Dann bleibt die Aufteilung nach LED-Anzahl.
  }

  return {
    ip: String(host).trim(),
    name: String(info.name || "WLED").slice(0, 40),
    count,
    udpPort: Number.isInteger(info.udpport) && info.udpport > 0 ? info.udpport : DEFAULT_UDP_PORT,
    version: String(info.ver || ""),
    segments,
  };
}

/**
 * Liest die Presets eines WLED-Geräts: das, was WLED statt Szenen kennt.
 * @returns {Promise<{id:number,name:string}[]>}
 */
async function getPresets(host) {
  const data = await getJson(host, "/presets.json", 5000);
  if (!data || typeof data !== "object") return [];
  return Object.entries(data)
    .map(([key, value]) => ({ id: Number(key), value }))
    .filter((p) => Number.isInteger(p.id) && p.id >= 1 && p.id <= 250 && p.value && typeof p.value === "object" && Object.keys(p.value).length > 0)
    .sort((a, b) => a.id - b.id)
    .map((p) => ({ id: p.id, name: typeof p.value.n === "string" && p.value.n.trim() ? p.value.n.trim().slice(0, 40) : `Preset ${p.id}` }));
}

/** Ruft ein Preset ab, so wie ein Tipp darauf in der Oberfläche von WLED. */
function applyPreset(host, id) {
  const { hostname, port } = splitHost(host);
  const payload = Buffer.from(JSON.stringify({ ps: id }));
  return new Promise((resolve, reject) => {
    const fail = () => reject(new WledError("unreachable", `Unter ${host} antwortet kein WLED-Gerät.`));
    const req = http.request(
      { hostname, port, path: "/json/state", method: "POST", timeout: 3000, headers: { "Content-Type": "application/json", "Content-Length": payload.length } },
      (res) => {
        res.resume();
        res.on("end", () => (res.statusCode < 400 ? resolve() : reject(new WledError("refused", `Das WLED-Gerät unter ${host} nimmt das Preset nicht an (HTTP ${res.statusCode}).`))));
      }
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", fail);
    req.end(payload);
  });
}

/** Sucht WLED-Geräte im lokalen Netz. */
async function discover() {
  const addresses = await mdnsSearch("_wled");
  const found = await Promise.all(addresses.map((ip) => probe(ip).catch(() => null)));
  return found.filter(Boolean).map((d) => ({ ip: d.ip, name: d.name, count: d.count }));
}

function newDevice(info) {
  return {
    id: crypto.randomBytes(4).toString("hex"),
    ...info,
    // Aufteilung: "all" ein Stück, "size" gleich große Gruppen, "segments" wie in WLED angelegt
    grouping: { mode: "all", size: 10 },
    // Presets des Geräts und das, das nach dem Freigeben abgerufen wird
    presets: [],
    preset: null,
  };
}

/** Prüft eine Aufteilung und gibt sie bereinigt zurück. */
function checkGrouping(device, grouping) {
  const mode = grouping && grouping.mode;
  if (mode === "all") return { mode, size: device.grouping.size };
  if (mode === "segments") {
    if (!device.segments.length) {
      throw new WledError("no_segments", "Auf diesem Gerät sind in WLED keine Segmente angelegt.");
    }
    return { mode, size: device.grouping.size };
  }
  if (mode === "size") {
    const size = Number(grouping.size);
    if (!Number.isInteger(size) || size < 1 || size > device.count) {
      throw new WledError("bad_size", `Die Gruppengröße muss zwischen 1 und ${device.count} LEDs liegen.`);
    }
    const least = Math.ceil(device.count / MAX_GROUPS);
    if (size < least) {
      throw new WledError(
        "too_many_groups",
        `Höchstens ${MAX_GROUPS} Gruppen je Gerät. Bei ${device.count} LEDs heißt das: mindestens ${least} LEDs je Gruppe.`
      );
    }
    return { mode, size };
  }
  throw new WledError("bad_grouping", "Unbekannte Aufteilung.");
}

/**
 * Teilt einen Strip in Gruppen. Jede Gruppe verhält sich im Patch wie eine Lampe.
 * @returns {{key:string, name:string, start:number, stop:number}[]} stop ist die erste LED nach der Gruppe
 */
function splitGroups(device) {
  const key = (i) => `wled:${device.id}:${i}`;
  const { mode, size } = device.grouping || { mode: "all" };

  if (mode === "segments" && device.segments && device.segments.length) {
    return device.segments
      .map((seg) => ({ name: seg.name, start: Math.max(0, seg.start), stop: Math.min(device.count, seg.stop) }))
      .filter((seg) => seg.stop > seg.start)
      .slice(0, MAX_GROUPS)
      .map((seg, i) => ({ key: key(i), name: `${device.name}, ${seg.name}`, start: seg.start, stop: seg.stop }));
  }

  if (mode === "size" && size >= 1 && size < device.count) {
    const groups = [];
    for (let start = 0; start < device.count && groups.length < MAX_GROUPS; start += size) {
      const stop = Math.min(device.count, start + size);
      groups.push({ key: key(groups.length), name: `${device.name}, Gruppe ${groups.length + 1}`, start, stop });
    }
    return groups;
  }

  return [{ key: key(0), name: device.name, start: 0, stop: device.count }];
}

/**
 * Baut die UDP-Pakete für einen ganzen Strip.
 * @param {Buffer|Uint8Array} pixels drei Bytes je LED: Rot, Grün, Blau
 */
function buildPackets(pixels, timeoutSeconds = REALTIME_TIMEOUT_S) {
  const leds = Math.floor(pixels.length / 3);
  const packets = [];
  for (let start = 0; start < leds; start += LEDS_PER_PACKET) {
    const n = Math.min(LEDS_PER_PACKET, leds - start);
    const packet = Buffer.allocUnsafe(4 + n * 3);
    packet[0] = 4; // DNRGB
    packet[1] = timeoutSeconds;
    packet.writeUInt16BE(start, 2);
    Buffer.from(pixels.buffer, pixels.byteOffset + start * 3, n * 3).copy(packet, 4);
    packets.push(packet);
  }
  return packets;
}

class WledOutput {
  constructor() {
    this.socket = dgram.createSocket("udp4");
    this.socket.on("error", () => {});
    this.socket.unref();
  }

  /** Schickt einen Satz Farbwerte an ein Gerät. */
  send(device, pixels) {
    const { hostname } = splitHost(device.ip);
    for (const packet of buildPackets(pixels)) {
      this.socket.send(packet, device.udpPort || DEFAULT_UDP_PORT, hostname, () => {});
    }
  }

  close() {
    try {
      this.socket.close();
    } catch (_) {}
  }
}

module.exports = {
  REALTIME_TIMEOUT_S,
  WledError,
  WledOutput,
  probe,
  getPresets,
  applyPreset,
  discover,
  newDevice,
  checkGrouping,
  splitGroups,
  buildPackets,
  MAX_GROUPS,
  LEDS_PER_PACKET,
};
