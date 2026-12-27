"use strict";
// sACN-Empfänger (ANSI E1.31). Nimmt Multicast und Unicast an, wählt je
// Universum die Quellen mit der höchsten Priorität und mischt gleichrangige
// Quellen nach HTP. Ohne Signal bleibt der letzte Stand erhalten.

const dgram = require("dgram");
const os = require("os");
const { EventEmitter } = require("events");

const SACN_PORT = 5568;
const ACN_ID = Buffer.from("ASC-E1.17\0\0\0", "ascii");
const SOURCE_TIMEOUT_MS = 2500;
const MAX_UNIVERSES = 256;
const MAX_SOURCES = 16;

const OPT_PREVIEW = 0x80;
const OPT_TERMINATED = 0x40;

/** Zerlegt ein E1.31-Datenpaket. Gibt null zurück, wenn es keines ist. */
function parsePacket(buf) {
  if (buf.length < 126) return null;
  if (buf.readUInt16BE(0) !== 0x0010) return null;
  if (buf.compare(ACN_ID, 0, 12, 4, 16) !== 0) return null;
  if (buf.readUInt32BE(18) !== 0x00000004) return null; // VECTOR_ROOT_E131_DATA
  if (buf.readUInt32BE(40) !== 0x00000002) return null; // VECTOR_E131_DATA_PACKET
  if (buf[117] !== 0x02) return null; // VECTOR_DMP_SET_PROPERTY
  const count = buf.readUInt16BE(123); // Startcode + Kanäle
  if (count < 1 || count > 513 || 125 + count > buf.length) return null;

  let nameEnd = buf.indexOf(0, 44);
  if (nameEnd < 0 || nameEnd > 108) nameEnd = 108;

  return {
    cid: buf.toString("hex", 22, 38),
    name: buf.toString("utf8", 44, nameEnd),
    priority: buf[108],
    sequence: buf[111],
    options: buf[112],
    universe: buf.readUInt16BE(113),
    startCode: buf[125],
    slots: buf.subarray(126, 125 + count),
  };
}

/** Baut ein E1.31-Datenpaket. Für den Testsender und die Tests. */
function buildPacket({ universe, slots, name = "sacn2hue", priority = 100, sequence = 0, cid, options = 0 }) {
  const n = slots.length;
  const buf = Buffer.alloc(126 + n);
  buf.writeUInt16BE(0x0010, 0);
  buf.writeUInt16BE(0x0000, 2);
  ACN_ID.copy(buf, 4);
  buf.writeUInt16BE(0x7000 | (buf.length - 16), 16);
  buf.writeUInt32BE(0x00000004, 18);
  (cid || Buffer.alloc(16, 0x5a)).copy(buf, 22, 0, 16);
  buf.writeUInt16BE(0x7000 | (buf.length - 38), 38);
  buf.writeUInt32BE(0x00000002, 40);
  buf.write(name.slice(0, 63), 44, "utf8");
  buf[108] = priority;
  buf.writeUInt16BE(0, 109);
  buf[111] = sequence & 0xff;
  buf[112] = options;
  buf.writeUInt16BE(universe, 113);
  buf.writeUInt16BE(0x7000 | (buf.length - 115), 115);
  buf[117] = 0x02;
  buf[118] = 0xa1;
  buf.writeUInt16BE(0x0000, 119);
  buf.writeUInt16BE(0x0001, 121);
  buf.writeUInt16BE(n + 1, 123);
  buf[125] = 0x00;
  Buffer.from(slots).copy(buf, 126);
  return buf;
}

function multicastAddress(universe) {
  return `239.255.${(universe >> 8) & 0xff}.${universe & 0xff}`;
}

function localAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const info of list || []) {
      if (info.family === "IPv4" && !info.internal) out.push(info.address);
    }
  }
  return out;
}

class SacnReceiver extends EventEmitter {
  constructor({ port = SACN_PORT } = {}) {
    super();
    this.port = port;
    this.universes = new Map();
    this.wanted = new Set();
    this.joined = new Set();
    this.socket = null;
    this.bound = false;
    this.error = null;
  }

  start() {
    this._open();
    this._housekeeping = setInterval(() => {
      if (!this.socket) this._open();
      this._refreshMemberships();
      this._measure();
    }, 1000);
    this._housekeeping.unref();
  }

  stop() {
    clearInterval(this._housekeeping);
    if (this.socket) {
      try {
        this.socket.close();
      } catch (_) {}
      this.socket = null;
      this.bound = false;
    }
  }

  _open() {
    const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
    this.socket = socket;
    socket.on("error", (err) => {
      this.error = err.code === "EADDRINUSE"
        ? `UDP-Port ${this.port} ist schon belegt. Läuft noch ein anderes sACN-Programm auf diesem Gerät?`
        : `sACN-Empfang gestört: ${err.message}`;
      this.bound = false;
      this.joined.clear();
      try {
        socket.close();
      } catch (_) {}
      if (this.socket === socket) this.socket = null;
    });
    socket.on("message", (msg, rinfo) => this._onMessage(msg, rinfo));
    socket.bind(this.port, () => {
      this.bound = true;
      this.error = null;
      this._refreshMemberships();
    });
  }

  /** Legt fest, für welche Universen Multicast abonniert wird. */
  setUniverses(list) {
    this.wanted = new Set(list);
    this._refreshMemberships();
  }

  _refreshMemberships() {
    if (!this.socket || !this.bound) return;
    const want = new Set();
    const addresses = localAddresses();
    for (const u of this.wanted) {
      for (const ip of addresses) want.add(`${multicastAddress(u)}|${ip}`);
    }
    for (const key of this.joined) {
      if (want.has(key)) continue;
      const [group, ip] = key.split("|");
      try {
        this.socket.dropMembership(group, ip);
      } catch (_) {}
      this.joined.delete(key);
    }
    for (const key of want) {
      if (this.joined.has(key)) continue;
      const [group, ip] = key.split("|");
      try {
        this.socket.addMembership(group, ip);
        this.joined.add(key);
      } catch (_) {
        // Schnittstelle noch nicht bereit. Der nächste Durchlauf versucht es wieder.
      }
    }
  }

  _onMessage(msg, rinfo) {
    const p = parsePacket(msg);
    if (!p || p.startCode !== 0x00) return;
    if (p.options & OPT_PREVIEW) return;
    if (p.universe < 1 || p.universe > 63999) return;

    let uni = this.universes.get(p.universe);
    if (!uni) {
      if (this.universes.size >= MAX_UNIVERSES) return;
      uni = { sources: new Map(), last: new Uint8Array(512), lastActive: 0, seen: false };
      this.universes.set(p.universe, uni);
    }

    if (p.options & OPT_TERMINATED) {
      uni.sources.delete(p.cid);
      return;
    }

    const now = Date.now();
    let src = uni.sources.get(p.cid);
    if (!src) {
      if (uni.sources.size >= MAX_SOURCES) return;
      src = { data: new Uint8Array(512), packets: 0, fps: 0, sequence: p.sequence };
      uni.sources.set(p.cid, src);
    } else {
      // Verspätete Pakete verwerfen (E1.31, Abschnitt 6.7.2).
      const diff = ((p.sequence - src.sequence + 128) & 0xff) - 128;
      if (diff <= 0 && diff > -20) return;
      src.sequence = p.sequence;
    }
    src.name = p.name;
    src.ip = rinfo.address;
    src.priority = p.priority;
    src.lastSeen = now;
    src.packets += 1;
    src.data.fill(0);
    src.data.set(p.slots.subarray(0, 512));
    uni.seen = true;
  }

  /**
   * Aktueller Stand eines Universums.
   * @returns {{data: Uint8Array, active: boolean}|null} null, solange nie etwas ankam
   */
  getDmx(universe, now = Date.now()) {
    const uni = this.universes.get(universe);
    if (!uni || !uni.seen) return null;

    let top = -1;
    let live = [];
    for (const [cid, src] of uni.sources) {
      if (now - src.lastSeen > SOURCE_TIMEOUT_MS) {
        uni.sources.delete(cid);
        continue;
      }
      if (src.priority > top) {
        top = src.priority;
        live = [src];
      } else if (src.priority === top) {
        live.push(src);
      }
    }
    if (live.length === 0) return { data: uni.last, active: false };

    if (live.length === 1) {
      uni.last.set(live[0].data);
    } else {
      uni.last.set(live[0].data);
      for (let s = 1; s < live.length; s++) {
        const d = live[s].data;
        for (let i = 0; i < 512; i++) if (d[i] > uni.last[i]) uni.last[i] = d[i];
      }
    }
    uni.lastActive = now;
    return { data: uni.last, active: true };
  }

  _measure() {
    const now = Date.now();
    for (const uni of this.universes.values()) {
      for (const [cid, src] of uni.sources) {
        if (now - src.lastSeen > SOURCE_TIMEOUT_MS) {
          uni.sources.delete(cid);
          continue;
        }
        src.fps = src.packets;
        src.packets = 0;
      }
    }
  }

  /** Übersicht für die Oberfläche. */
  status(now = Date.now()) {
    const universes = [];
    const numbers = new Set([...this.universes.keys(), ...this.wanted]);
    for (const u of [...numbers].sort((a, b) => a - b)) {
      const uni = this.universes.get(u);
      const sources = [];
      if (uni) {
        for (const src of uni.sources.values()) {
          if (now - src.lastSeen > SOURCE_TIMEOUT_MS) continue;
          sources.push({ name: src.name, ip: src.ip, priority: src.priority, fps: src.fps });
        }
      }
      if (sources.length === 0 && !this.wanted.has(u)) continue;
      universes.push({ universe: u, patched: this.wanted.has(u), active: sources.length > 0, sources });
    }
    return { listening: this.bound, error: this.error, port: this.port, universes };
  }
}

module.exports = { SacnReceiver, parsePacket, buildPacket, multicastAddress, SACN_PORT, SOURCE_TIMEOUT_MS };
