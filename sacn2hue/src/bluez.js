"use strict";
// Zugriff auf BlueZ, den Bluetooth-Dienst von Linux, über den D-Bus des
// Systems. sacn2hue braucht davon wenig: Adapter finden, in der Nähe suchen,
// ein Gerät verbinden und Bytes auf eine Characteristic schreiben.

const { EventEmitter } = require("events");
const { DBus, variant } = require("./dbus");

const BLUEZ = "org.bluez";
const ADAPTER = "org.bluez.Adapter1";
const DEVICE = "org.bluez.Device1";
const CHARACTERISTIC = "org.bluez.GattCharacteristic1";
const PROPERTIES = "org.freedesktop.DBus.Properties";
const OBJECT_MANAGER = "org.freedesktop.DBus.ObjectManager";

class BluezError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** Macht aus den Fehlern von BlueZ Sätze, die in der Oberfläche stehen können. */
function explain(err, what) {
  if (err instanceof BluezError) return err;
  const name = String((err && err.name) || "");
  const text = String((err && err.message) || err);
  if (name === "org.freedesktop.DBus.Error.ServiceUnknown" || name === "org.freedesktop.DBus.Error.NameHasNoOwner") {
    return new BluezError("no_bluez", "Auf diesem Rechner läuft kein Bluetooth-Dienst (BlueZ).");
  }
  if (name === "org.freedesktop.DBus.Error.AccessDenied") {
    return new BluezError("denied", "sacn2hue darf Bluetooth hier nicht benutzen. Es fehlt die Berechtigung für BlueZ.");
  }
  if (name === "org.bluez.Error.NotReady") return new BluezError("off", "Der Bluetooth-Adapter ist ausgeschaltet.");
  if (name === "timeout") return new BluezError("timeout", `${what}: keine Antwort. Ist die Lampe eingeschaltet und in Reichweite?`);
  return new BluezError("bluez", `${what}: ${text}`);
}

class Bluez extends EventEmitter {
  /** @param {{address?:string}} [options] Busadresse; ohne Angabe der Systembus */
  constructor({ address } = {}) {
    super();
    this.address = address;
    this.bus = null;
    this._opening = null;
    // Objektpfad -> { Schnittstelle -> Eigenschaften }, wie BlueZ sie meldet
    this.objects = new Map();
    this._watched = new Set();
  }

  get open() {
    return Boolean(this.bus && !this.bus.closed);
  }

  /** Verbindet sich mit dem Bus und liest, was BlueZ kennt. Mehrfach aufrufbar. */
  connect() {
    if (this.open) return Promise.resolve();
    if (!this._opening) {
      this._opening = this._connect().finally(() => {
        this._opening = null;
      });
    }
    return this._opening;
  }

  async _connect() {
    let bus;
    try {
      bus = await DBus.connect(this.address);
    } catch (err) {
      throw new BluezError("no_bus", `Kein Zugang zum Bluetooth-Dienst. ${err.message}`);
    }
    bus.on("signal", (m) => this._onSignal(m));
    bus.on("close", () => {
      if (this.bus !== bus) return;
      this.bus = null;
      this.objects.clear();
      this._watched.clear();
      this.emit("closed");
    });
    this.bus = bus;
    try {
      // Neue und verschwundene Geräte meldet BlueZ über den Objektverwalter.
      await bus.addMatch(`type='signal',sender='${BLUEZ}',interface='${OBJECT_MANAGER}'`);
      await this.refresh();
    } catch (err) {
      bus.close();
      throw explain(err, "Bluetooth");
    }
  }

  close() {
    if (this.bus) this.bus.close();
  }

  _call(path, iface, member, signature, body, timeout) {
    if (!this.open) return Promise.reject(new BluezError("no_bus", "Keine Verbindung zum Bluetooth-Dienst."));
    return this.bus.call({ destination: BLUEZ, path, interface: iface, member, signature, body, timeout });
  }

  /** Liest den ganzen Bestand von BlueZ neu. */
  async refresh() {
    const [objects] = await this._call("/", OBJECT_MANAGER, "GetManagedObjects");
    this.objects = new Map(Object.entries(objects));
  }

  _onSignal(m) {
    if (m.interface === OBJECT_MANAGER && m.member === "InterfacesAdded") {
      const [path, interfaces] = m.body;
      this.objects.set(path, { ...(this.objects.get(path) || {}), ...interfaces });
      if (interfaces[DEVICE]) this.emit("device", path);
    } else if (m.interface === OBJECT_MANAGER && m.member === "InterfacesRemoved") {
      const [path, interfaces] = m.body;
      const known = this.objects.get(path);
      if (!known) return;
      for (const iface of interfaces) delete known[iface];
      if (Object.keys(known).length === 0) this.objects.delete(path);
      if (interfaces.includes(DEVICE)) this.emit("device", path);
    } else if (m.interface === PROPERTIES && m.member === "PropertiesChanged") {
      const [iface, changed, invalidated] = m.body;
      const known = this.objects.get(m.path);
      if (known && known[iface]) {
        Object.assign(known[iface], changed);
        for (const name of invalidated || []) delete known[iface][name];
      }
      if (iface === DEVICE) this.emit("device", m.path);
      // Eine Benachrichtigung der Lampe kommt als neuer Wert der Characteristic.
      if (iface === CHARACTERISTIC && Buffer.isBuffer(changed.Value)) this.emit("value", m.path, changed.Value);
    }
  }

  /**
   * Bestellt die Änderungsmeldungen eines Geräts. Ohne das hört sacn2hue nicht
   * mit, denn bei laufender Suche meldet BlueZ jedes Funkpaket jedes Geräts.
   */
  async watch(devicePath) {
    if (this._watched.has(devicePath)) return;
    this._watched.add(devicePath);
    await this.bus.addMatch(`type='signal',sender='${BLUEZ}',interface='${PROPERTIES}',path_namespace='${devicePath}'`);
  }

  // --------------------------------------------------------------- Adapter

  /** @returns {{path:string, address:string, powered:boolean}[]} */
  adapters() {
    const out = [];
    for (const [path, interfaces] of this.objects) {
      const a = interfaces[ADAPTER];
      if (a) out.push({ path, address: String(a.Address || ""), powered: Boolean(a.Powered) });
    }
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }

  /** Der Adapter, über den gesucht und verbunden wird. */
  adapter() {
    const all = this.adapters();
    if (all.length === 0) throw new BluezError("no_adapter", "An diesem Rechner gibt es keinen Bluetooth-Adapter.");
    const powered = all.find((a) => a.powered);
    if (!powered) throw new BluezError("off", "Der Bluetooth-Adapter ist ausgeschaltet.");
    return powered;
  }

  /** Objektpfad, unter dem BlueZ ein Gerät mit dieser Adresse führt. */
  devicePath(address) {
    return `${this.adapter().path}/dev_${String(address).toUpperCase().replace(/:/g, "_")}`;
  }

  /** @returns {{path:string,address:string,name:string,rssi:?number,connected:boolean,resolved:boolean}|null} */
  device(path) {
    const d = (this.objects.get(path) || {})[DEVICE];
    if (!d) return null;
    return {
      path,
      address: String(d.Address || ""),
      name: String(d.Name || d.Alias || ""),
      rssi: typeof d.RSSI === "number" ? d.RSSI : null,
      connected: Boolean(d.Connected),
      resolved: Boolean(d.ServicesResolved),
    };
  }

  devices() {
    const out = [];
    for (const path of this.objects.keys()) {
      const d = this.device(path);
      if (d) out.push(d);
    }
    return out;
  }

  /** Startet eine Suche. Läuft schon eine, etwa die von Home Assistant, hängt sich diese an. */
  async _startDiscovery() {
    const adapter = this.adapter();
    try {
      await this._call(adapter.path, ADAPTER, "SetDiscoveryFilter", "a{sv}", [{ Transport: variant("s", "le") }]);
    } catch (_) {
      // Ein Filter ist nicht nötig; ältere Versionen kennen ihn nicht.
    }
    try {
      await this._call(adapter.path, ADAPTER, "StartDiscovery");
    } catch (err) {
      if (!/InProgress/.test(String(err.name))) throw explain(err, "Suche");
      return () => Promise.resolve();
    }
    return () => this._call(adapter.path, ADAPTER, "StopDiscovery").catch(() => {});
  }

  /**
   * Sucht eine Weile nach Geräten in der Nähe und liest danach den Bestand.
   * Gelesen wird noch während der Suche, denn die Empfangsstärke nennt BlueZ
   * nur, solange gesucht wird.
   */
  async discover(ms) {
    const stop = await this._startDiscovery();
    try {
      await new Promise((resolve) => setTimeout(resolve, ms));
      await this.refresh();
    } finally {
      await stop();
    }
  }

  /**
   * Sucht, bis BlueZ ein bestimmtes Gerät gesehen hat.
   * @returns {Promise<boolean>} gefunden?
   */
  async find(devicePath, ms) {
    if (this.device(devicePath)) return true;
    const stop = await this._startDiscovery();
    try {
      const deadline = Date.now() + ms;
      while (!this.device(devicePath) && Date.now() < deadline && this.open) {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    } finally {
      await stop();
    }
    return Boolean(this.device(devicePath));
  }

  // ---------------------------------------------------------------- Geräte

  async connectDevice(path, timeout = 25000) {
    try {
      await this._call(path, DEVICE, "Connect", "", [], timeout);
    } catch (err) {
      if (/AlreadyConnected/.test(String(err.name))) return;
      throw explain(err, "Verbinden");
    }
  }

  disconnectDevice(path) {
    return this._call(path, DEVICE, "Disconnect").catch(() => {});
  }

  /** Fragt eine Eigenschaft frisch ab, statt dem zuletzt gemeldeten Stand zu trauen. */
  async property(path, iface, name) {
    const [value] = await this._call(path, PROPERTIES, "Get", "ss", [iface, name]);
    const known = this.objects.get(path);
    if (known && known[iface]) known[iface][name] = value;
    return value;
  }

  /** Characteristics eines verbundenen Geräts: { path, uuid }. */
  characteristics(devicePath) {
    const out = [];
    for (const [path, interfaces] of this.objects) {
      const c = interfaces[CHARACTERISTIC];
      if (c && path.startsWith(devicePath + "/")) out.push({ path, uuid: String(c.UUID || "").toLowerCase() });
    }
    return out;
  }

  /** Schreibt ohne Rückmeldung der Lampe; so sind viele Werte pro Sekunde möglich. */
  write(characteristicPath, bytes) {
    return this._call(characteristicPath, CHARACTERISTIC, "WriteValue", "aya{sv}", [Buffer.from(bytes), { type: variant("s", "command") }], 5000);
  }

  startNotify(characteristicPath) {
    return this._call(characteristicPath, CHARACTERISTIC, "StartNotify", "", [], 5000);
  }
}

module.exports = { Bluez, BluezError, explain };
