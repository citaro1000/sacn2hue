"use strict";
// Hue-Entertainment-Stream: meldet den Bereich an der Bridge an, baut die
// verschlüsselte DTLS-Verbindung auf und schickt die Farbwerte.

const { EventEmitter } = require("events");
const { dtls } = require("node-dtls-client");
const api = require("./hue-api");

const DTLS_PORT = Number(process.env.HUE_DTLS_PORT) || 2100;
const MAX_CHANNELS = 20;

/**
 * Baut eine HueStream-Nachricht (Version 2, Farbraum RGB, 16 Bit je Farbe).
 * @param {string} areaId Kennung des Entertainment-Bereichs (36 Zeichen)
 * @param {number} sequence laufende Nummer
 * @param {{id:number,r:number,g:number,b:number}[]} channels Werte 0–65535
 */
function buildFrame(areaId, sequence, channels) {
  const n = Math.min(channels.length, MAX_CHANNELS);
  const buf = Buffer.alloc(52 + 7 * n);
  buf.write("HueStream", 0, "ascii");
  buf[9] = 0x02; // Version 2.0
  buf[10] = 0x00;
  buf[11] = sequence & 0xff;
  buf[12] = 0x00;
  buf[13] = 0x00;
  buf[14] = 0x00; // Farbraum RGB
  buf[15] = 0x00;
  buf.write(areaId, 16, 36, "ascii");
  let o = 52;
  for (let i = 0; i < n; i++) {
    const ch = channels[i];
    buf[o] = ch.id;
    buf.writeUInt16BE(ch.r, o + 1);
    buf.writeUInt16BE(ch.g, o + 3);
    buf.writeUInt16BE(ch.b, o + 5);
    o += 7;
  }
  return buf;
}

class HueStream extends EventEmitter {
  constructor() {
    super();
    this.wanted = false;
    this.state = "idle"; // idle | starting | streaming | error
    this.message = "";
    this.bridge = null;
    this.areaId = null;
    this.socket = null;
    this.sequence = 0;
    this._generation = 0;
    this._retry = null;
    this._watchdog = null;
    this._failures = 0;
    this._missedChecks = 0;
    this._stopping = Promise.resolve();
  }

  get connected() {
    return this.state === "streaming" && this.socket !== null;
  }

  _set(state, message = "") {
    if (this.state === state && this.message === message) return;
    this.state = state;
    this.message = message;
    this.emit("state", state, message);
  }

  start(bridge, areaId) {
    this.wanted = true;
    this.bridge = bridge;
    this.areaId = areaId;
    this._failures = 0;
    this._connect();
  }

  /** Beendet den Stream und gibt die Lampen an die Bridge zurück. */
  stop() {
    this.wanted = false;
    this._generation += 1;
    clearTimeout(this._retry);
    clearInterval(this._watchdog);
    const hadSession = this.state !== "idle";
    const { bridge, areaId } = this;
    this._closeSocket();
    this._set("idle");
    if (hadSession && bridge && areaId) {
      // Ohne Abmeldung beendet die Bridge den Stream nach etwa zehn Sekunden selbst.
      this._stopping = api.stopStream(bridge, areaId).catch(() => {});
    }
    return this._stopping;
  }

  _closeSocket() {
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      try {
        socket.close();
      } catch (_) {}
    }
  }

  async _connect() {
    const generation = ++this._generation;
    clearTimeout(this._retry);
    clearInterval(this._watchdog);
    this._closeSocket();
    this._set("starting");
    const { bridge, areaId } = this;

    // Eine laufende Abmeldung erst abschließen lassen, sonst überholt sie die Anmeldung.
    await this._stopping;
    if (generation !== this._generation) return;

    try {
      await api.startStream(bridge, areaId);
    } catch (err) {
      if (generation !== this._generation) return;
      return this._fail(err.message, err.code === "unauthorized");
    }
    if (generation !== this._generation) return;

    let socket;
    try {
      socket = dtls.createSocket({
        type: "udp4",
        address: bridge.ip.replace(/:\d+$/, ""),
        port: DTLS_PORT,
        psk: { [bridge.appId]: Buffer.from(bridge.clientkey, "hex") },
        timeout: 5000,
        ciphers: ["TLS_PSK_WITH_AES_128_GCM_SHA256"],
      });
    } catch (err) {
      return this._fail(`Verschlüsselte Verbindung nicht möglich: ${err.message}`);
    }
    const discard = () => {
      try {
        socket.close();
      } catch (_) {}
    };

    socket.on("connected", () => {
      if (generation !== this._generation) return discard();
      this.socket = socket;
      this._failures = 0;
      this._missedChecks = 0;
      this._set("streaming");
      this._watchdog = setInterval(() => this._check(generation), 5000);
    });
    socket.on("error", (err) => {
      if (generation !== this._generation) return;
      this.socket = null;
      discard();
      this._fail(`Verbindung zur Bridge abgebrochen: ${err && err.message ? err.message : err}`);
    });
    socket.on("close", () => {
      if (generation !== this._generation) return;
      this.socket = null;
      if (this.wanted) this._fail("Die Bridge hat die Verbindung geschlossen.");
    });
  }

  /** Fragt die Bridge, ob der Bereich noch streamt, und baut sonst neu auf. */
  async _check(generation) {
    if (generation !== this._generation || !this.wanted) return;
    try {
      const status = await api.getAreaStatus(this.bridge, this.areaId);
      if (generation !== this._generation) return;
      this._missedChecks = 0;
      if (status !== "active") this._fail("Die Bridge hat den Stream beendet.");
    } catch (err) {
      if (generation !== this._generation) return;
      // Eine einzelne verpasste Antwort ist kein Grund, einen laufenden Stream abzubauen.
      this._missedChecks += 1;
      if (this._missedChecks >= 3 || err.code === "unauthorized") {
        this._fail(err.message, err.code === "unauthorized");
      }
    }
  }

  _fail(message, fatal = false) {
    this._generation += 1;
    clearInterval(this._watchdog);
    clearTimeout(this._retry);
    this._closeSocket();
    this._set("error", message);
    if (!this.wanted || fatal) return;
    this._failures += 1;
    const delay = Math.min(2000 * this._failures, 10000);
    this._retry = setTimeout(() => {
      if (this.wanted) this._connect();
    }, delay);
  }

  /** Schickt einen Satz Farbwerte. Tut nichts, solange keine Verbindung steht. */
  send(channels) {
    if (!this.connected) return;
    this.sequence = (this.sequence + 1) & 0xff;
    try {
      this.socket.send(buildFrame(this.areaId, this.sequence, channels));
    } catch (_) {
      // Verbindungsfehler meldet das Socket selbst.
    }
  }
}

module.exports = { HueStream, buildFrame, MAX_CHANNELS };
