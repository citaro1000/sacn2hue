"use strict";
// Ausgabe an Bluetooth-Lampen (siehe ledble.js). Hält zu jeder Lampe, die
// gerade gebraucht wird, eine Verbindung, baut sie nach einem Abriss wieder
// auf und schickt Farben nur so oft, wie Bluetooth sie sicher überträgt.

const { Bluez, BluezError, explain } = require("./bluez");
const { WRITE_UUIDS, NOTIFY_UUIDS, STATE_QUERY, colorCommand, powerCommand, isKnownName, parseState } = require("./ledble");

// Abstand zwischen zwei Farbwerten an dieselbe Lampe. Schneller folgende
// Werte entfallen; es zählt immer der neueste.
const MIN_INTERVAL_MS = 50;
const SERVICES_TIMEOUT_MS = 15000;
// So lange sucht sacn2hue nach einer Lampe, die BlueZ noch nicht gesehen hat.
const SEARCH_MS = 10000;
const RETRY_MS = [1000, 3000, 6000, 12000, 30000];
const BLINK_MS = 300;
const BLINK_COUNT = 3;
// So lange wartet „Blinken“ auf eine Verbindung, die erst aufgebaut werden muss.
const IDENTIFY_WINDOW_MS = 30000;

const pack = (r, g, b) => (r << 16) | (g << 8) | b;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class BleOutput {
  /**
   * @param {object} [options]
   * @param {Bluez} [options.bluez] Zugriff auf BlueZ; ohne Angabe über den Systembus
   * @param {number} [options.minIntervalMs]
   */
  constructor({ bluez = new Bluez(), minIntervalMs = MIN_INTERVAL_MS, retryMs = RETRY_MS } = {}) {
    this.bluez = bluez;
    this.minIntervalMs = minIntervalMs;
    this.retryMs = retryMs;
    this.lamps = new Map(); // Kennung des Geräts -> Zustand
    this.scanning = false;

    bluez.on("device", (path) => this._onDevice(path));
    bluez.on("value", (path, data) => this._onValue(path, data));
    bluez.on("closed", () => {
      for (const lamp of this.lamps.values()) {
        if (lamp.phase !== "idle") this._lost(lamp, "Die Verbindung zum Bluetooth-Dienst ist abgebrochen.");
      }
    });
  }

  _lamp(device) {
    let lamp = this.lamps.get(device.id);
    if (!lamp) {
      lamp = {
        id: device.id, address: device.address, name: device.name,
        phase: "idle", // idle | connecting | ready | waiting
        run: 0, attempt: 0, retryAt: 0, error: "", searching: false,
        path: null, writePath: null, notifyPath: null, info: null,
        pending: null, sent: null, lastWrite: 0, busy: false, timer: null,
        identify: null, identifyUntil: 0,
      };
      this.lamps.set(device.id, lamp);
    }
    lamp.address = device.address;
    lamp.name = device.name;
    return lamp;
  }

  /**
   * Gleicht die Verbindungen mit dem Bedarf ab. Bei jedem Durchlauf aufrufen.
   * @param {Array<{id:string,address:string,name:string}>} devices alle eingerichteten Lampen
   * @param {Set<string>} wanted Kennungen der Lampen, die jetzt Farben bekommen sollen
   */
  update(devices, wanted, now = Date.now()) {
    const ids = new Set();
    for (const device of devices) {
      ids.add(device.id);
      const lamp = this._lamp(device);
      if (lamp.identifyUntil && now > lamp.identifyUntil && lamp.identify !== "running") {
        lamp.identify = null;
        lamp.identifyUntil = 0;
      }
      const want = wanted.has(device.id) || Boolean(lamp.identify);
      if (want) {
        if (lamp.phase === "idle" || (lamp.phase === "waiting" && now >= lamp.retryAt)) this._connect(lamp);
        else if (lamp.phase === "ready" && lamp.identify === "pending") this._blink(lamp);
      } else if (lamp.phase !== "idle") {
        this._release(lamp);
      }
    }
    for (const [id, lamp] of this.lamps) {
      if (ids.has(id)) continue;
      this._release(lamp);
      this.lamps.delete(id);
    }
  }

  async _connect(lamp) {
    const run = ++lamp.run;
    const stale = () => run !== lamp.run;
    lamp.phase = "connecting";
    lamp.writePath = lamp.notifyPath = null;
    const bluez = this.bluez;
    try {
      await bluez.connect();
      if (stale()) return;
      const path = bluez.devicePath(lamp.address);
      lamp.path = path;
      await bluez.watch(path);

      // BlueZ kennt nur Geräte, die es bei einer Suche gesehen hat.
      if (!bluez.device(path)) {
        lamp.searching = true;
        const found = await bluez.find(path, SEARCH_MS);
        lamp.searching = false;
        if (stale()) return;
        if (!found) {
          throw new BluezError("not_found", `„${lamp.name}“ ist nicht zu finden. Ist die Lampe eingeschaltet und in Reichweite?`);
        }
      }

      await bluez.connectDevice(path);
      if (stale()) return;
      await this._servicesResolved(path, stale);
      if (stale()) return;

      let found = bluez.characteristics(path);
      if (found.length === 0) {
        await bluez.refresh();
        found = bluez.characteristics(path);
      }
      const pick = (uuids) => uuids.map((uuid) => found.find((c) => c.uuid === uuid)).find(Boolean);
      const write = pick(WRITE_UUIDS);
      if (!write) {
        throw new BluezError("no_characteristic", `„${lamp.name}“ lässt sich so nicht steuern: Dem Gerät fehlt der Kanal, über den diese Lampen Befehle annehmen.`);
      }
      const notify = pick(NOTIFY_UUIDS);
      lamp.writePath = write.path;
      lamp.notifyPath = notify ? notify.path : null;

      await bluez.write(write.path, powerCommand(true));
      if (stale()) return;
      // Die Statusabfrage verrät das Modell. Sie ist nur zur Anzeige da.
      if (notify) {
        bluez
          .startNotify(notify.path)
          .then(() => bluez.write(write.path, STATE_QUERY))
          .catch(() => {});
      }

      lamp.phase = "ready";
      lamp.attempt = 0;
      lamp.error = "";
      lamp.sent = null;
      console.log(`Bluetooth: „${lamp.name}“ verbunden.`);
      this._flush(lamp);
    } catch (err) {
      if (stale()) return;
      this._lost(lamp, explain(err, lamp.name).message);
    }
  }

  /** Wartet, bis BlueZ die Dienste des Geräts gelesen hat. */
  async _servicesResolved(path, stale) {
    const deadline = Date.now() + SERVICES_TIMEOUT_MS;
    for (let round = 1; ; round++) {
      const device = this.bluez.device(path);
      if (device && device.resolved) return;
      if (stale()) return;
      if (Date.now() > deadline) throw new BluezError("timeout", "Die Lampe hat ihre Dienste nicht gemeldet.");
      await sleep(150);
      // Falls eine Änderungsmeldung verloren ging: gelegentlich nachfragen.
      if (round % 8 === 0) await this.bluez.property(path, "org.bluez.Device1", "ServicesResolved").catch(() => {});
    }
  }

  /** Verbindung weg oder nicht zustande gekommen: später noch einmal versuchen. */
  _lost(lamp, message) {
    lamp.run += 1;
    lamp.searching = false;
    clearTimeout(lamp.timer);
    lamp.timer = null;
    lamp.busy = false;
    if (lamp.identify === "running") lamp.identify = "pending";
    const wait = this.retryMs[Math.min(lamp.attempt, this.retryMs.length - 1)];
    lamp.attempt += 1;
    lamp.phase = "waiting";
    lamp.retryAt = Date.now() + wait;
    if (lamp.error !== message) console.log(`Bluetooth: ${message}`);
    lamp.error = message;
    lamp.writePath = lamp.notifyPath = null;
  }

  /** Lampe wird nicht mehr gebraucht: Verbindung abbauen. */
  _release(lamp) {
    lamp.run += 1;
    lamp.searching = false;
    clearTimeout(lamp.timer);
    lamp.timer = null;
    const connected = lamp.phase === "ready" || lamp.phase === "connecting";
    lamp.phase = "idle";
    lamp.attempt = 0;
    lamp.error = "";
    lamp.busy = false;
    lamp.pending = lamp.sent = null;
    lamp.writePath = lamp.notifyPath = null;
    lamp.identify = null;
    lamp.identifyUntil = 0;
    if (connected && lamp.path && this.bluez.open) {
      this.bluez.disconnectDevice(lamp.path);
      console.log(`Bluetooth: „${lamp.name}“ freigegeben.`);
    }
  }

  _onDevice(path) {
    for (const lamp of this.lamps.values()) {
      if (lamp.path !== path || lamp.phase !== "ready") continue;
      const device = this.bluez.device(path);
      if (!device || !device.connected) this._lost(lamp, `Die Verbindung zu „${lamp.name}“ ist abgebrochen.`);
    }
  }

  _onValue(path, data) {
    for (const lamp of this.lamps.values()) {
      if (lamp.notifyPath !== path) continue;
      const state = parseState(data);
      if (state) lamp.info = state;
    }
  }

  // ----------------------------------------------------------------- Farben

  /** Gibt einer Lampe ihre Farbe. Gesendet wird, sobald Bluetooth wieder Platz hat. */
  send(device, r, g, b) {
    const lamp = this.lamps.get(device.id);
    if (!lamp) return;
    lamp.pending = pack(r, g, b);
    this._flush(lamp);
  }

  _flush(lamp) {
    if (lamp.phase !== "ready" || lamp.busy || lamp.identify === "running") return;
    if (lamp.pending === null || lamp.pending === lamp.sent) return;
    const wait = lamp.lastWrite + this.minIntervalMs - Date.now();
    if (wait > 0) {
      if (!lamp.timer) {
        lamp.timer = setTimeout(() => {
          lamp.timer = null;
          this._flush(lamp);
        }, wait);
      }
      return;
    }
    const value = lamp.pending;
    const run = lamp.run;
    lamp.busy = true;
    lamp.lastWrite = Date.now();
    this.bluez.write(lamp.writePath, colorCommand((value >> 16) & 255, (value >> 8) & 255, value & 255)).then(
      () => {
        if (run !== lamp.run) return;
        lamp.busy = false;
        lamp.sent = value;
        this._flush(lamp);
      },
      (err) => {
        if (run !== lamp.run) return;
        this._lost(lamp, explain(err, lamp.name).message);
      }
    );
  }

  /**
   * Lässt eine Lampe blinken, damit man sie im Raum findet. Ist sie nicht
   * verbunden, wird sie dafür verbunden.
   */
  identify(device) {
    const lamp = this._lamp(device);
    if (lamp.identify) return;
    lamp.identify = "pending";
    lamp.identifyUntil = Date.now() + IDENTIFY_WINDOW_MS;
  }

  async _blink(lamp) {
    const run = lamp.run;
    lamp.identify = "running";
    try {
      for (let i = 0; i < BLINK_COUNT * 2; i++) {
        if (run !== lamp.run) return;
        const on = i % 2 === 0;
        await this.bluez.write(lamp.writePath, on ? colorCommand(255, 255, 255) : colorCommand(0, 0, 0));
        await sleep(BLINK_MS);
      }
      // Danach wieder zeigen, was die Lampe vorher zeigte, soweit bekannt.
      if (run === lamp.run && lamp.pending === null && lamp.info) {
        await this.bluez.write(lamp.writePath, colorCommand(...lamp.info.rgb));
      }
    } catch (err) {
      if (run === lamp.run) this._lost(lamp, explain(err, lamp.name).message);
      return;
    }
    if (run !== lamp.run) return;
    lamp.identify = null;
    lamp.identifyUntil = 0;
    lamp.sent = null;
    this._flush(lamp);
  }

  // ----------------------------------------------------------------- Anzeige

  /** Zustand einer Lampe in Worten für die Oberfläche. */
  status(id) {
    const lamp = this.lamps.get(id);
    if (!lamp || lamp.phase === "idle") return { state: "off", text: "" };
    // Nach einem Fehlschlag bleibt der Grund stehen, bis die Verbindung wieder steht.
    if (lamp.phase === "connecting" && lamp.error) return { state: "error", text: lamp.error };
    if (lamp.phase === "connecting") return { state: "busy", text: lamp.searching ? "Sucht die Lampe …" : "Verbindet …" };
    if (lamp.phase === "waiting") return { state: "error", text: lamp.error };
    return { state: "ok", text: lamp.info ? `Verbunden, ${lamp.info.description}` : "Verbunden" };
  }

  /** Wie viele Lampen sind in welcher Phase? */
  counts() {
    const out = { ready: 0, connecting: 0, waiting: 0, firstError: "" };
    for (const lamp of this.lamps.values()) {
      if (lamp.phase === "ready") out.ready += 1;
      else if (lamp.phase === "connecting") out.connecting += 1;
      else if (lamp.phase === "waiting") {
        out.waiting += 1;
        if (!out.firstError) out.firstError = lamp.error;
      }
    }
    return out;
  }

  /**
   * Sucht Lampen in der Nähe.
   * @param {number} ms Dauer der Suche
   * @returns {Promise<{lamps:{address:string,name:string,rssi:?number}[], others:number}>}
   *   lamps: Geräte mit einem Namen dieser Lampenfamilie, die stärksten zuerst.
   *   others: Zahl der übrigen Bluetooth-Geräte in Reichweite.
   */
  async scan(ms = 6000) {
    if (this.scanning) throw new BluezError("busy", "Es läuft schon eine Suche.");
    this.scanning = true;
    try {
      await this.bluez.connect();
      await this.bluez.discover(ms);
      const near = this.bluez.devices().filter((d) => d.rssi !== null || d.connected);
      const lamps = near
        .filter((d) => isKnownName(d.name))
        .sort((a, b) => (b.rssi === null ? -200 : b.rssi) - (a.rssi === null ? -200 : a.rssi))
        .map((d) => ({ address: d.address.toUpperCase(), name: d.name, rssi: d.rssi }));
      return { lamps, others: near.length - lamps.length };
    } catch (err) {
      throw explain(err, "Suche");
    } finally {
      this.scanning = false;
    }
  }

  /** Gibt alle Lampen frei, etwa beim Beenden. */
  async shutdown() {
    for (const lamp of this.lamps.values()) this._release(lamp);
    await sleep(100);
    this.bluez.close();
  }
}

module.exports = { BleOutput, MIN_INTERVAL_MS };
