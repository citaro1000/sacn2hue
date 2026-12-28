"use strict";
// Kleiner D-Bus-Client ohne fremde Pakete. sacn2hue spricht darüber mit BlueZ,
// dem Bluetooth-Dienst von Linux. Er kann Methoden aufrufen und Signale
// empfangen; für das nachgebaute BlueZ in tools/ kann er auch selbst einen
// Dienst anbieten.
//
// Umgesetzt ist, was die D-Bus-Spezifikation für Nachrichten über einen
// Unix-Socket verlangt: Anmeldung mit EXTERNAL, alle Grundtypen, Felder,
// Strukturen, Wörterbücher und Varianten.

const net = require("net");
const fs = require("fs");
const { EventEmitter } = require("events");

const TYPE = { CALL: 1, RETURN: 2, ERROR: 3, SIGNAL: 4 };
const FIELD = { PATH: 1, INTERFACE: 2, MEMBER: 3, ERROR_NAME: 4, REPLY_SERIAL: 5, DESTINATION: 6, SENDER: 7, SIGNATURE: 8 };
const FIELD_TYPE = { 1: "o", 2: "s", 3: "s", 4: "s", 5: "u", 6: "s", 7: "s", 8: "g", 9: "u" };
const NO_REPLY_EXPECTED = 1;
const MAX_MESSAGE = 32 * 1024 * 1024;

const ALIGN = { y: 1, b: 4, n: 2, q: 2, i: 4, u: 4, x: 8, t: 8, d: 8, s: 4, o: 4, g: 1, a: 4, "(": 8, "{": 8, v: 1, h: 4 };

class DBusError extends Error {
  /** @param {string} name Fehlername des Dienstes, etwa org.bluez.Error.Failed */
  constructor(name, message) {
    super(message || name);
    this.name = name;
    this.dbus = true;
  }
}

/** Verpackt einen Wert als Variante mit ausdrücklicher Signatur. */
function variant(signature, value) {
  return { signature, value };
}

// ------------------------------------------------------------- Signaturen

/**
 * Zerlegt eine Signatur in ihre vollständigen Typen.
 * @returns {Array<{code:string, child?:object, children?:object[]}>}
 */
function parseSignature(signature) {
  let i = 0;
  const one = () => {
    const code = signature[i++];
    if (code === undefined) throw new Error("Signatur endet zu früh");
    if (code === "a") return { code, child: one() };
    if (code === "(" || code === "{") {
      const close = code === "(" ? ")" : "}";
      const children = [];
      while (signature[i] !== close) {
        if (i >= signature.length) throw new Error("Signatur nicht geschlossen");
        children.push(one());
      }
      i += 1;
      return { code, children };
    }
    if (!"ybnqiuxtdsogvh".includes(code)) throw new Error(`Unbekannter Typ „${code}“ in der Signatur`);
    return { code };
  };
  const types = [];
  while (i < signature.length) types.push(one());
  return types;
}

// --------------------------------------------------------------- Schreiben

class Writer {
  constructor() {
    this.buffer = Buffer.alloc(256);
    this.length = 0;
  }

  _room(bytes) {
    if (this.length + bytes <= this.buffer.length) return;
    const bigger = Buffer.alloc(Math.max(this.buffer.length * 2, this.length + bytes));
    this.buffer.copy(bigger, 0, 0, this.length);
    this.buffer = bigger;
  }

  align(n) {
    const pad = (n - (this.length % n)) % n;
    this._room(pad);
    this.buffer.fill(0, this.length, this.length + pad);
    this.length += pad;
  }

  bytes(data) {
    this._room(data.length);
    Buffer.from(data).copy(this.buffer, this.length);
    this.length += data.length;
  }

  write(type, value) {
    const code = type.code;
    this.align(ALIGN[code]);
    switch (code) {
      case "y":
        this._room(1);
        this.buffer.writeUInt8(value & 0xff, this.length);
        this.length += 1;
        break;
      case "b":
        this._room(4);
        this.buffer.writeUInt32LE(value ? 1 : 0, this.length);
        this.length += 4;
        break;
      case "n":
        this._room(2);
        this.buffer.writeInt16LE(value, this.length);
        this.length += 2;
        break;
      case "q":
        this._room(2);
        this.buffer.writeUInt16LE(value, this.length);
        this.length += 2;
        break;
      case "i":
        this._room(4);
        this.buffer.writeInt32LE(value, this.length);
        this.length += 4;
        break;
      case "u":
      case "h":
        this._room(4);
        this.buffer.writeUInt32LE(value, this.length);
        this.length += 4;
        break;
      case "x":
        this._room(8);
        this.buffer.writeBigInt64LE(BigInt(value), this.length);
        this.length += 8;
        break;
      case "t":
        this._room(8);
        this.buffer.writeBigUInt64LE(BigInt(value), this.length);
        this.length += 8;
        break;
      case "d":
        this._room(8);
        this.buffer.writeDoubleLE(value, this.length);
        this.length += 8;
        break;
      case "s":
      case "o": {
        const text = Buffer.from(String(value), "utf8");
        this._room(4);
        this.buffer.writeUInt32LE(text.length, this.length);
        this.length += 4;
        this.bytes(text);
        this.bytes([0]);
        break;
      }
      case "g": {
        const text = Buffer.from(String(value), "latin1");
        this.bytes([text.length]);
        this.bytes(text);
        this.bytes([0]);
        break;
      }
      case "a": {
        this._room(4);
        const lengthAt = this.length;
        this.length += 4;
        this.align(ALIGN[type.child.code]);
        const start = this.length;
        if (type.child.code === "y") {
          this.bytes(Buffer.isBuffer(value) ? value : Buffer.from(value));
        } else if (type.child.code === "{") {
          // Wörterbuch: aus einem Objekt oder einer Map
          const entries = value instanceof Map ? [...value.entries()] : Object.entries(value);
          for (const entry of entries) this.write(type.child, entry);
        } else {
          for (const item of value) this.write(type.child, item);
        }
        this.buffer.writeUInt32LE(this.length - start, lengthAt);
        break;
      }
      case "(":
      case "{":
        type.children.forEach((child, i) => this.write(child, value[i]));
        break;
      case "v": {
        if (!value || typeof value.signature !== "string") throw new Error("Eine Variante braucht { signature, value }");
        const inner = parseSignature(value.signature);
        if (inner.length !== 1) throw new Error("Eine Variante trägt genau einen Wert");
        this.write({ code: "g" }, value.signature);
        this.write(inner[0], value.value);
        break;
      }
      default:
        throw new Error(`Typ „${code}“ lässt sich nicht schreiben`);
    }
  }

  result() {
    return this.buffer.subarray(0, this.length);
  }
}

/** Verpackt Werte nach einer Signatur. */
function marshal(signature, values) {
  const writer = new Writer();
  parseSignature(signature).forEach((type, i) => writer.write(type, values[i]));
  return Buffer.from(writer.result());
}

// ------------------------------------------------------------------ Lesen

class Reader {
  constructor(buffer, littleEndian, offset = 0) {
    this.buffer = buffer;
    this.le = littleEndian;
    this.pos = offset;
  }

  align(n) {
    this.pos += (n - (this.pos % n)) % n;
  }

  _need(bytes) {
    if (this.pos + bytes > this.buffer.length) throw new Error("Nachricht endet zu früh");
  }

  u32() {
    this.align(4);
    this._need(4);
    const v = this.le ? this.buffer.readUInt32LE(this.pos) : this.buffer.readUInt32BE(this.pos);
    this.pos += 4;
    return v;
  }

  read(type) {
    const code = type.code;
    const b = this.buffer;
    const le = this.le;
    this.align(ALIGN[code]);
    switch (code) {
      case "y":
        this._need(1);
        return b.readUInt8(this.pos++);
      case "b":
        return this.u32() !== 0;
      case "n": {
        this._need(2);
        const v = le ? b.readInt16LE(this.pos) : b.readInt16BE(this.pos);
        this.pos += 2;
        return v;
      }
      case "q": {
        this._need(2);
        const v = le ? b.readUInt16LE(this.pos) : b.readUInt16BE(this.pos);
        this.pos += 2;
        return v;
      }
      case "i": {
        this._need(4);
        const v = le ? b.readInt32LE(this.pos) : b.readInt32BE(this.pos);
        this.pos += 4;
        return v;
      }
      case "u":
      case "h":
        return this.u32();
      case "x":
      case "t": {
        this._need(8);
        const v =
          code === "x"
            ? le ? b.readBigInt64LE(this.pos) : b.readBigInt64BE(this.pos)
            : le ? b.readBigUInt64LE(this.pos) : b.readBigUInt64BE(this.pos);
        this.pos += 8;
        // Als gewöhnliche Zahl, solange sie exakt bleibt
        return v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v;
      }
      case "d": {
        this._need(8);
        const v = le ? b.readDoubleLE(this.pos) : b.readDoubleBE(this.pos);
        this.pos += 8;
        return v;
      }
      case "s":
      case "o": {
        const length = this.u32();
        this._need(length + 1);
        const text = b.toString("utf8", this.pos, this.pos + length);
        this.pos += length + 1;
        return text;
      }
      case "g": {
        this._need(1);
        const length = b.readUInt8(this.pos++);
        this._need(length + 1);
        const text = b.toString("latin1", this.pos, this.pos + length);
        this.pos += length + 1;
        return text;
      }
      case "a": {
        const length = this.u32();
        this.align(ALIGN[type.child.code]);
        this._need(length);
        const end = this.pos + length;
        if (type.child.code === "y") {
          const data = Buffer.from(b.subarray(this.pos, end));
          this.pos = end;
          return data;
        }
        if (type.child.code === "{") {
          const out = {};
          while (this.pos < end) {
            const [key, value] = this.read(type.child);
            out[key] = value;
          }
          return out;
        }
        const out = [];
        while (this.pos < end) out.push(this.read(type.child));
        return out;
      }
      case "(":
      case "{":
        return type.children.map((child) => this.read(child));
      case "v": {
        const signature = this.read({ code: "g" });
        const inner = parseSignature(signature);
        if (inner.length !== 1) throw new Error("Variante mit ungültiger Signatur");
        return this.read(inner[0]);
      }
      default:
        throw new Error(`Typ „${code}“ lässt sich nicht lesen`);
    }
  }
}

/** Liest Werte nach einer Signatur. Varianten kommen ausgepackt zurück. */
function unmarshal(signature, buffer, littleEndian = true) {
  const reader = new Reader(buffer, littleEndian);
  return parseSignature(signature).map((type) => reader.read(type));
}

// ------------------------------------------------------------- Nachrichten

const HEADER_FIELDS = parseSignature("a(yv)")[0];

/**
 * Baut eine Nachricht.
 * @param {object} m { type, serial, path, interface, member, errorName, replySerial, destination, signature, body, flags }
 */
function buildMessage(m) {
  const body = m.signature ? marshal(m.signature, m.body || []) : Buffer.alloc(0);
  const fields = [];
  const add = (code, value) => {
    if (value !== undefined && value !== null && value !== "") fields.push([code, variant(FIELD_TYPE[code], value)]);
  };
  add(FIELD.PATH, m.path);
  add(FIELD.INTERFACE, m.interface);
  add(FIELD.MEMBER, m.member);
  add(FIELD.ERROR_NAME, m.errorName);
  add(FIELD.REPLY_SERIAL, m.replySerial);
  add(FIELD.DESTINATION, m.destination);
  add(FIELD.SIGNATURE, m.signature);

  const head = new Writer();
  head.bytes([0x6c, m.type, m.flags || 0, 1]); // "l": kleinstes Byte zuerst
  head.write({ code: "u" }, body.length);
  head.write({ code: "u" }, m.serial);
  head.write(HEADER_FIELDS, fields);
  head.align(8);
  return Buffer.concat([head.result(), body]);
}

/**
 * Liest eine Nachricht vom Anfang eines Puffers.
 * @returns {null|{size:number, message:object}} null, solange sie noch nicht vollständig da ist
 */
function parseMessage(buffer) {
  if (buffer.length < 16) return null;
  const le = buffer[0] === 0x6c;
  if (!le && buffer[0] !== 0x42) throw new Error("Unbekannte Byte-Reihenfolge");
  const u32 = (at) => (le ? buffer.readUInt32LE(at) : buffer.readUInt32BE(at));
  const bodyLength = u32(4);
  const fieldsLength = u32(12);
  const headerLength = 16 + fieldsLength + ((8 - ((16 + fieldsLength) % 8)) % 8);
  const size = headerLength + bodyLength;
  if (size > MAX_MESSAGE) throw new Error("Nachricht zu groß");
  if (buffer.length < size) return null;

  const reader = new Reader(buffer.subarray(0, headerLength), le, 12);
  const fields = {};
  for (const [code, value] of reader.read(HEADER_FIELDS)) fields[code] = value;
  const signature = fields[FIELD.SIGNATURE] || "";
  const message = {
    type: buffer[1],
    flags: buffer[2],
    serial: u32(8),
    path: fields[FIELD.PATH],
    interface: fields[FIELD.INTERFACE],
    member: fields[FIELD.MEMBER],
    errorName: fields[FIELD.ERROR_NAME],
    replySerial: fields[FIELD.REPLY_SERIAL],
    destination: fields[FIELD.DESTINATION],
    sender: fields[FIELD.SENDER],
    signature,
    body: signature ? unmarshal(signature, buffer.subarray(headerLength, size), le) : [],
  };
  return { size, message };
}

// --------------------------------------------------------------- Verbindung

/** Adresse des Systembusses: aus der Umgebung, sonst der übliche Ort. */
function systemBusAddress() {
  if (process.env.DBUS_SYSTEM_BUS_ADDRESS) return process.env.DBUS_SYSTEM_BUS_ADDRESS;
  const usual = ["/run/dbus/system_bus_socket", "/var/run/dbus/system_bus_socket"];
  return "unix:path=" + (usual.find((p) => fs.existsSync(p)) || usual[0]);
}

/** Liest den Socket aus einer Busadresse wie "unix:path=/run/dbus/system_bus_socket". */
function socketPath(address) {
  for (const part of String(address).split(";")) {
    const m = /^unix:(.*)$/.exec(part.trim());
    if (!m) continue;
    const options = Object.fromEntries(m[1].split(",").map((kv) => kv.split("=").map(decodeURIComponent)));
    if (options.path) return options.path;
    if (options.abstract) return "\0" + options.abstract;
  }
  throw new Error(`Mit der Busadresse „${address}“ kann sacn2hue nichts anfangen. Erwartet wird unix:path=…`);
}

class DBus extends EventEmitter {
  /**
   * Verbindet sich mit einem Bus und meldet sich an.
   * @param {string} [address] Busadresse; ohne Angabe der Systembus
   * @returns {Promise<DBus>}
   */
  static connect(address = systemBusAddress()) {
    return new Promise((resolve, reject) => {
      let path;
      try {
        path = socketPath(address);
      } catch (err) {
        return reject(err);
      }
      const socket = net.createConnection(path);
      const bus = new DBus(socket);
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(err);
      };
      socket.once("error", (err) => fail(new Error(`Der D-Bus unter ${path.replace("\0", "@")} ist nicht erreichbar (${err.code || err.message}).`)));
      socket.once("connect", () => {
        // Anmeldung: Der Bus liest die Benutzerkennung selbst vom Socket ab.
        const uid = typeof process.getuid === "function" ? String(process.getuid()) : "0";
        socket.write("\0AUTH EXTERNAL " + Buffer.from(uid).toString("hex") + "\r\n");
      });
      let text = "";
      const onAuth = (chunk) => {
        text += chunk.toString("latin1");
        const end = text.indexOf("\r\n");
        if (end < 0) return;
        const line = text.slice(0, end);
        socket.removeListener("data", onAuth);
        if (!line.startsWith("OK")) return fail(new Error(`Der D-Bus lehnt die Anmeldung ab (${line}).`));
        socket.write("BEGIN\r\n");
        bus._start(Buffer.from(text.slice(end + 2), "latin1"));
        bus
          .call({ destination: "org.freedesktop.DBus", path: "/org/freedesktop/DBus", interface: "org.freedesktop.DBus", member: "Hello" })
          .then(([name]) => {
            bus.name = name;
            settled = true;
            resolve(bus);
          }, fail);
      };
      socket.on("data", onAuth);
    });
  }

  constructor(socket) {
    super();
    this.socket = socket;
    this.name = null;
    this.closed = false;
    this._serial = 0;
    this._pending = new Map(); // Seriennummer -> { resolve, reject, timer }
    this._buffer = Buffer.alloc(0);
    /** Für Dienste: bekommt jeden Methodenaufruf und liefert { signature, body } oder wirft DBusError. */
    this.onCall = null;
  }

  _start(rest) {
    this.socket.on("data", (chunk) => this._onData(chunk));
    this.socket.on("error", () => {});
    this.socket.on("close", () => this._onClose());
    if (rest.length) this._onData(rest);
  }

  _onClose() {
    if (this.closed) return;
    this.closed = true;
    for (const { reject, timer } of this._pending.values()) {
      clearTimeout(timer);
      reject(new Error("Die Verbindung zum D-Bus ist abgebrochen."));
    }
    this._pending.clear();
    this.emit("close");
  }

  _onData(chunk) {
    this._buffer = this._buffer.length ? Buffer.concat([this._buffer, chunk]) : chunk;
    for (;;) {
      let parsed;
      try {
        parsed = parseMessage(this._buffer);
      } catch (err) {
        // Mit einem unlesbaren Strom ist nichts mehr anzufangen.
        this.socket.destroy();
        return;
      }
      if (!parsed) return;
      this._buffer = this._buffer.subarray(parsed.size);
      this._dispatch(parsed.message);
    }
  }

  _dispatch(m) {
    if (m.type === TYPE.RETURN || m.type === TYPE.ERROR) {
      const waiting = this._pending.get(m.replySerial);
      if (!waiting) return;
      this._pending.delete(m.replySerial);
      clearTimeout(waiting.timer);
      if (m.type === TYPE.RETURN) waiting.resolve(m.body);
      else waiting.reject(new DBusError(m.errorName || "Fehler", typeof m.body[0] === "string" ? m.body[0] : m.errorName));
    } else if (m.type === TYPE.SIGNAL) {
      this.emit("signal", m);
    } else if (m.type === TYPE.CALL) {
      this._answer(m);
    }
  }

  async _answer(m) {
    const wantsReply = !(m.flags & NO_REPLY_EXPECTED);
    try {
      if (!this.onCall) throw new DBusError("org.freedesktop.DBus.Error.UnknownMethod", "Hier gibt es keine Methoden.");
      const result = (await this.onCall(m)) || {};
      if (wantsReply) {
        this._send({ type: TYPE.RETURN, replySerial: m.serial, destination: m.sender, signature: result.signature || "", body: result.body || [] });
      }
    } catch (err) {
      if (!wantsReply) return;
      const name = err && err.dbus ? err.name : "org.freedesktop.DBus.Error.Failed";
      this._send({ type: TYPE.ERROR, replySerial: m.serial, destination: m.sender, errorName: name, signature: "s", body: [String((err && err.message) || err)] });
    }
  }

  _send(m) {
    const serial = (this._serial = (this._serial % 0xffffffff) + 1);
    this.socket.write(buildMessage({ ...m, serial }));
    return serial;
  }

  /**
   * Ruft eine Methode auf.
   * @param {object} m { destination, path, interface, member, signature, body, timeout }
   * @returns {Promise<any[]>} die Rückgabewerte
   */
  call(m) {
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(new Error("Die Verbindung zum D-Bus ist geschlossen."));
      let serial;
      try {
        serial = this._send({ ...m, type: TYPE.CALL });
      } catch (err) {
        return reject(err);
      }
      const timer = setTimeout(() => {
        this._pending.delete(serial);
        reject(new DBusError("timeout", `Keine Antwort auf ${m.member} innerhalb von ${Math.round((m.timeout || 10000) / 1000)} Sekunden.`));
      }, m.timeout || 10000);
      this._pending.set(serial, { resolve, reject, timer });
    });
  }

  /** Bestellt Signale, die auf die Regel passen. */
  addMatch(rule) {
    return this.call({ destination: "org.freedesktop.DBus", path: "/org/freedesktop/DBus", interface: "org.freedesktop.DBus", member: "AddMatch", signature: "s", body: [rule] });
  }

  removeMatch(rule) {
    return this.call({ destination: "org.freedesktop.DBus", path: "/org/freedesktop/DBus", interface: "org.freedesktop.DBus", member: "RemoveMatch", signature: "s", body: [rule] });
  }

  /** Für Dienste: einen Namen auf dem Bus belegen. */
  async requestName(name) {
    const [result] = await this.call({ destination: "org.freedesktop.DBus", path: "/org/freedesktop/DBus", interface: "org.freedesktop.DBus", member: "RequestName", signature: "su", body: [name, 4] });
    if (result !== 1) throw new Error(`Der Name ${name} ist auf dem Bus schon vergeben.`);
  }

  /** Für Dienste: ein Signal aussenden. */
  emitSignal(m) {
    if (!this.closed) this._send({ ...m, type: TYPE.SIGNAL });
  }

  close() {
    this.socket.destroy();
  }
}

module.exports = { DBus, DBusError, variant, marshal, unmarshal, parseSignature, buildMessage, parseMessage, systemBusAddress, socketPath, TYPE };
