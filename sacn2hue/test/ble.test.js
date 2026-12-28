"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { colorCommand, powerCommand, parseState, isKnownName, cleanAddress, WRITE_UUIDS, NOTIFY_UUIDS } = require("../src/ledble");
const { BleOutput } = require("../src/ble");
const { Bluez, BluezError } = require("../src/bluez");
const { serve, tempDir } = require("./helpers");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const hex = (bytes) => Buffer.from(bytes).toString("hex");

// ------------------------------------------------------------- Protokoll

test("Protokoll: Befehle wie in led-ble", () => {
  assert.equal(hex(colorCommand(255, 0, 10)), "56ff000a00f0aa");
  assert.equal(hex(colorCommand(300, -4, 1.6)), "56ff000200f0aa", "Werte bleiben im Bereich");
  assert.equal(hex(powerCommand(true)), "cc2333");
  assert.equal(hex(powerCommand(false)), "cc2433");
  assert.deepEqual(parseState(Buffer.from("6610234100010a141e000399", "hex")), {
    model: 0x10, description: "Controller Dream", on: true, rgb: [10, 20, 30], version: 3,
  });
  assert.equal(parseState(Buffer.from("cc2333", "hex")), null);
  assert.equal(parseState(Buffer.from("66772441000100000000ff99", "hex")).description, "Unbekanntes Modell");
  assert.equal(WRITE_UUIDS[2], "0000ffd9-0000-1000-8000-00805f9b34fb");
  assert.equal(NOTIFY_UUIDS[2], "0000ffd4-0000-1000-8000-00805f9b34fb");
});

test("Protokoll: Namen und Adressen", () => {
  for (const name of ["Dream~9988776655EE", "Triones:C10511000166", "LEDBLE-DE1254F9", "LEDBlue-C2AF4BD5", "QHM-095F"]) {
    assert.equal(isKnownName(name), true, name);
  }
  for (const name of ["ELK-BLEDOM", "Govee_H6159", "", undefined, "dream~klein"]) assert.equal(isKnownName(name), false, String(name));
  assert.equal(cleanAddress(" 99:88:77:66:55:ee "), "99:88:77:66:55:EE");
  assert.equal(cleanAddress("99-88-77-66-55-EE"), "99:88:77:66:55:EE");
  assert.equal(cleanAddress("9988776655ee"), "99:88:77:66:55:EE");
  for (const bad of ["", "99:88:77:66:55", "99:88:77:66:55:EG", "Dream~9988776655EE", null]) assert.equal(cleanAddress(bad), null, String(bad));
});

// --------------------------------------------- Ausgabe mit nachgestelltem BlueZ

/** BlueZ-Attrappe im Speicher: kennt Geräte, merkt sich Verbindungen und Schreibzugriffe. */
class FakeBluez extends EventEmitter {
  constructor() {
    super();
    this.open = false;
    this.known = new Map();
    this.chars = new Map();
    this.writes = [];
    this.disconnected = [];
    this.connectFailures = 0;
    this.findable = new Set();
  }

  add(address, { write = "ffd9", notify = "ffd4" } = {}) {
    const p = this.devicePath(address);
    this.known.set(p, { path: p, address, name: "Dream~" + address.replace(/:/g, ""), rssi: -50, connected: false, resolved: false });
    const uuid = (part) => `0000${part}-0000-1000-8000-00805f9b34fb`;
    const list = [];
    if (write) list.push({ path: p + "/service0010/char0011", uuid: uuid(write) });
    if (notify) list.push({ path: p + "/service0020/char0021", uuid: uuid(notify) });
    this.chars.set(p, list);
    return p;
  }

  async connect() { this.open = true; }
  close() { this.open = false; }
  devicePath(address) { return "/org/bluez/hci0/dev_" + address.replace(/:/g, "_"); }
  async watch() {}
  device(p) { return this.known.get(p) || null; }
  devices() { return [...this.known.values()]; }
  async find(p) {
    if (this.findable.has(p)) this.add(p.slice(-17).replace(/_/g, ":"));
    return this.known.has(p);
  }
  async discover() {}
  async refresh() {}
  async property() {}
  async connectDevice(p) {
    if (this.connectFailures > 0) {
      this.connectFailures -= 1;
      throw new BluezError("bluez", "Verbinden: le-connection-abort-by-local");
    }
    Object.assign(this.known.get(p), { connected: true, resolved: true });
  }
  disconnectDevice(p) {
    this.disconnected.push(p);
    const d = this.known.get(p);
    if (d) Object.assign(d, { connected: false, resolved: false });
    return Promise.resolve();
  }
  characteristics(p) { return this.known.get(p).connected ? this.chars.get(p) : []; }
  async write(charPath, bytes) {
    if (this.writeFails) throw new BluezError("bluez", "Not connected");
    this.writes.push({ path: charPath, data: hex(bytes), at: Date.now() });
  }
  async startNotify() {}
  /** Lampe fällt aus der Reichweite. */
  drop(p) {
    Object.assign(this.known.get(p), { connected: false, resolved: false });
    this.emit("device", p);
  }
}

const LAMP = { id: "a", address: "99:88:77:66:55:EE", name: "Regal" };
const colours = (bluez) => bluez.writes.filter((w) => w.data.startsWith("56")).map((w) => w.data.slice(2, 8));

function stage(options = {}) {
  const bluez = new FakeBluez();
  const ble = new BleOutput({ bluez, minIntervalMs: 20, retryMs: [30], ...options });
  const original = console.log;
  console.log = () => {}; // die Ausgabe protokolliert Verbindungen
  return { bluez, ble, done: () => (console.log = original) };
}

test("Bluetooth: verbindet, schaltet ein und schickt die Farbe", async () => {
  const s = stage();
  try {
    const p = s.bluez.add(LAMP.address);
    assert.deepEqual(s.ble.status("a"), { state: "off", text: "" });
    s.ble.update([LAMP], new Set(["a"]));
    s.ble.send(LAMP, 255, 128, 0);
    assert.equal(s.ble.status("a").state, "busy");
    await sleep(30);
    assert.deepEqual(s.ble.status("a"), { state: "ok", text: "Verbunden" });
    // Zuerst einschalten; danach Farbe und Statusabfrage, in beliebiger Reihenfolge
    assert.equal(s.bluez.writes[0].data, "cc2333");
    assert.deepEqual(s.bluez.writes.map((w) => w.data).sort(), ["56ff800000f0aa", "cc2333", "ef0177"]);
    assert.ok(s.bluez.writes.every((w) => w.path === p + "/service0010/char0011"));

    // Die Statusantwort verrät das Modell.
    s.bluez.emit("value", p + "/service0020/char0021", Buffer.from("6610234100010a141e000399", "hex"));
    assert.equal(s.ble.status("a").text, "Verbunden, Controller Dream");

    // Dieselbe Farbe noch einmal: nichts zu senden
    s.ble.send(LAMP, 255, 128, 0);
    await sleep(30);
    assert.equal(colours(s.bluez).length, 1);
  } finally {
    s.done();
  }
});

test("Bluetooth: höchstens ein Wert je Abstand, der neueste gewinnt", async () => {
  const s = stage({ minIntervalMs: 40 });
  try {
    s.bluez.add(LAMP.address);
    s.ble.update([LAMP], new Set(["a"]));
    await sleep(20);
    const start = Date.now();
    // 100 verschiedene Farben in 200 ms, wie bei einem schnellen Fade
    for (let i = 1; i <= 100; i++) {
      s.ble.send(LAMP, i, 0, 0);
      await sleep(2);
    }
    await sleep(80);
    const sent = colours(s.bluez);
    const seconds = (Date.now() - start) / 1000;
    assert.ok(sent.length <= Math.ceil(seconds / 0.04) + 1, `${sent.length} Werte in ${seconds} s`);
    assert.ok(sent.length >= 3, `${sent.length} Werte`);
    assert.equal(sent[sent.length - 1], "640000", "der letzte Wert kommt an");
    const gaps = s.bluez.writes.filter((w) => w.data.startsWith("56")).map((w, i, all) => (i ? w.at - all[i - 1].at : 99));
    assert.ok(Math.min(...gaps) >= 35, `kleinster Abstand ${Math.min(...gaps)} ms`);
  } finally {
    s.done();
  }
});

test("Bluetooth: nach einem Abriss verbindet sich die Lampe neu und bekommt die Farbe wieder", async () => {
  const s = stage();
  try {
    const p = s.bluez.add(LAMP.address);
    const tick = () => {
      s.ble.update([LAMP], new Set(["a"]));
      s.ble.send(LAMP, 1, 2, 3);
    };
    tick();
    await sleep(30);
    assert.equal(s.ble.status("a").state, "ok");
    s.bluez.drop(p);
    assert.deepEqual(s.ble.status("a"), { state: "error", text: "Die Verbindung zu „Regal“ ist abgebrochen." });
    tick(); // noch in der Wartezeit
    assert.equal(s.ble.lamps.get("a").phase, "waiting");
    await sleep(40);
    tick();
    await sleep(30);
    assert.equal(s.ble.status("a").state, "ok");
    assert.deepEqual(colours(s.bluez), ["010203", "010203"]);
  } finally {
    s.done();
  }
});

test("Bluetooth: Fehlschläge werden benannt und wiederholt", async () => {
  const s = stage();
  try {
    // Lampe nicht in Reichweite
    s.ble.update([LAMP], new Set(["a"]));
    await sleep(20);
    assert.deepEqual(s.ble.status("a"), { state: "error", text: "„Regal“ ist nicht zu finden. Ist die Lampe eingeschaltet und in Reichweite?" });
    // Sie taucht bei der nächsten Suche auf, das Verbinden klappt erst beim zweiten Mal.
    s.bluez.findable.add(s.bluez.devicePath(LAMP.address));
    s.bluez.connectFailures = 1;
    await sleep(40);
    s.ble.update([LAMP], new Set(["a"]));
    await sleep(20);
    assert.equal(s.ble.status("a").text, "Verbinden: le-connection-abort-by-local");
    await sleep(40);
    s.ble.update([LAMP], new Set(["a"]));
    await sleep(20);
    assert.equal(s.ble.status("a").state, "ok");

    // Ein Gerät ohne den Kanal für Befehle
    const other = { id: "b", address: "11:22:33:44:55:66", name: "Fremd" };
    s.bluez.add(other.address, { write: "aaaa", notify: null });
    s.ble.update([LAMP, other], new Set(["a", "b"]));
    await sleep(20);
    assert.match(s.ble.status("b").text, /^„Fremd“ lässt sich so nicht steuern/);
    assert.deepEqual(s.ble.counts(), { ready: 1, connecting: 0, waiting: 1, firstError: s.ble.status("b").text });
  } finally {
    s.done();
  }
});

test("Bluetooth: nicht mehr gebraucht heißt trennen", async () => {
  const s = stage();
  try {
    const p = s.bluez.add(LAMP.address);
    s.ble.update([LAMP], new Set(["a"]));
    await sleep(30);
    s.ble.update([LAMP], new Set());
    assert.deepEqual(s.bluez.disconnected, [p]);
    assert.equal(s.ble.status("a").state, "off");
    // Farben an eine freigegebene Lampe gehen nirgends hin.
    const before = s.bluez.writes.length;
    s.ble.send(LAMP, 9, 9, 9);
    await sleep(30);
    assert.equal(s.bluez.writes.length, before);

    // Eine entfernte Lampe wird ebenfalls getrennt und vergessen.
    s.ble.update([LAMP], new Set(["a"]));
    await sleep(30);
    s.ble.update([], new Set(["a"]));
    assert.equal(s.bluez.disconnected.length, 2);
    assert.equal(s.ble.lamps.size, 0);
  } finally {
    s.done();
  }
});

test("Bluetooth: Blinken verbindet eine freie Lampe und gibt sie danach wieder frei", async () => {
  const s = stage();
  try {
    const p = s.bluez.add(LAMP.address);
    s.ble.identify(LAMP);
    for (let i = 0; i < 110; i++) {
      s.ble.update([LAMP], new Set());
      await sleep(20);
    }
    assert.deepEqual(colours(s.bluez), ["ffffff", "000000", "ffffff", "000000", "ffffff", "000000"]);
    assert.deepEqual(s.bluez.disconnected, [p]);
    assert.equal(s.ble.status("a").state, "off");
  } finally {
    s.done();
  }
});

test("Bluetooth: Suche nennt nur Lampen dieser Familie in Reichweite", async () => {
  const s = stage();
  try {
    s.bluez.add("99:88:77:66:55:EE");
    s.bluez.add("AA:BB:CC:00:00:01");
    s.bluez.known.get(s.bluez.devicePath("AA:BB:CC:00:00:01")).rssi = -40;
    s.bluez.known.set("/x", { path: "/x", address: "11:22:33:44:55:66", name: "ELK-BLEDOM", rssi: -30, connected: false });
    s.bluez.known.set("/y", { path: "/y", address: "11:22:33:44:55:77", name: "Dream~ALT", rssi: null, connected: false });
    assert.deepEqual(await s.ble.scan(5), {
      lamps: [
        { address: "AA:BB:CC:00:00:01", name: "Dream~AABBCC000001", rssi: -40 },
        { address: "99:88:77:66:55:EE", name: "Dream~9988776655EE", rssi: -50 },
      ],
      others: 1,
    });
  } finally {
    s.done();
  }
});

// ------------------------------------------------------ Ablauf und Schnittstelle

/** Ausgabe-Attrappe für den Ablauf: merkt sich, was verlangt wird. */
function fakeOutput() {
  return {
    wanted: [], sent: [], identified: [],
    update(devices, wanted) { this.wanted = [...wanted]; },
    send(device, r, g, b) { this.sent.push([device.id, r, g, b]); },
    identify(device) { this.identified.push(device.id); },
    status: () => ({ state: "ok", text: "Verbunden" }),
    counts() { return { ready: this.wanted.length, connecting: 0, waiting: 0, firstError: "" }; },
    scan: async () => ({ lamps: [{ address: "99:88:77:66:55:EE", name: "Dream~9988776655EE", rssi: -50 }, { address: "AA:BB:CC:00:00:01", name: "QHM-1", rssi: -70 }], others: 2 }),
    shutdown: async () => {},
  };
}

test("Schnittstelle: Lampen suchen, hinzufügen, umbenennen, entfernen", async () => {
  const ble = fakeOutput();
  const s = await serve({ ble });
  try {
    let r = await s.post("/api/ble/add", { address: "keine" });
    assert.deepEqual([r.status, r.json.error], [400, "bad_address"]);
    r = await s.post("/api/ble/add", { address: "99-88-77-66-55-ee", name: "  Dream~9988776655EE " });
    assert.equal(r.status, 200);
    const lamp = r.json.ble[0];
    assert.deepEqual([lamp.address, lamp.name], ["99:88:77:66:55:EE", "Dream~9988776655EE"]);
    assert.deepEqual(r.json.fixtures.find((g) => g.id === "ble"), { id: "ble", kind: "ble", title: "Bluetooth", items: [{ key: `ble:${lamp.id}`, name: "Dream~9988776655EE" }] });
    assert.equal((await s.post("/api/ble/add", { address: "99:88:77:66:55:EE" })).json.error, "known_device");

    // Die Suche lässt eingerichtete Lampen weg.
    r = await s.post("/api/ble/scan", {});
    assert.deepEqual(r.json, { lamps: [{ address: "AA:BB:CC:00:00:01", name: "QHM-1", rssi: -70 }], others: 2 });

    r = await s.post("/api/ble/update", { id: lamp.id, name: "Regal links" });
    assert.equal(r.json.ble[0].name, "Regal links");
    assert.equal((await s.post("/api/ble/update", { id: lamp.id, name: " " })).json.error, "bad_name");
    assert.equal((await s.post("/api/ble/update", { id: "x", name: "A" })).status, 404);

    // ohne Namen: aus der Adresse
    r = await s.post("/api/ble/add", { address: "AABBCC000001" });
    assert.equal(r.json.ble[1].name, "Lampe 00:01");
    r = await s.post("/api/ble/remove", { id: lamp.id });
    assert.deepEqual(r.json.ble.map((b) => b.address), ["AA:BB:CC:00:00:01"]);
    for (let i = 2; i <= 8; i++) await s.post("/api/ble/add", { address: `AA:BB:CC:00:00:0${i}` });
    assert.equal((await s.post("/api/ble/add", { address: "AA:BB:CC:00:00:10" })).json.error, "too_many");
  } finally {
    s.close();
  }
});

test("Ablauf: gepatchte Lampen bekommen Dimmer mal Farbe, solange sACN anliegt", async () => {
  const ble = fakeOutput();
  const dmx = { 7: new Uint8Array(512) };
  dmx[7].set([128, 255, 100, 0, 0], 0); // Dimmer halb, Farbe 255/100/0, Shutter offen
  const s = await serve({ ble, dmx });
  try {
    const a = (await s.post("/api/ble/add", { address: "99:88:77:66:55:EE", name: "A" })).json.ble[0];
    const b = (await s.post("/api/ble/add", { address: "AA:BB:CC:00:00:01", name: "B" })).json.ble[1];
    s.engine.tick();
    assert.deepEqual([ble.wanted, ble.sent], [[], []], "ohne Adresse wird nichts verbunden");
    assert.equal(s.engine.status().ble.text, "Noch keine Lampe gepatcht");

    await s.post("/api/patch", { key: `ble:${a.id}`, dim: { u: 7, a: 1 }, rgb: { u: 7, a: 2 }, shutter: { u: 7, a: 5 } });
    s.engine.tick();
    assert.deepEqual(ble.wanted, [a.id]);
    assert.deepEqual(ble.sent, [[a.id, 128, 50, 0]]);
    assert.deepEqual(s.engine.live[`ble:${a.id}`], [128, 255, 100, 0, 0]);
    assert.deepEqual(s.engine.status().ble, { state: "ok", text: "Verbunden, 1 Lampe" });
    assert.deepEqual(s.engine.status().bleStates[b.id], { state: "ok", text: "Verbunden" });
    assert.deepEqual(s.sacn.universes, [7]);

    // Signal weg: Lampen werden freigegeben, es geht nichts mehr hinaus.
    s.config.data.settings.releaseSeconds = 0;
    s.sacn.active = false;
    await sleep(5);
    ble.sent.length = 0;
    s.engine.tick();
    assert.deepEqual([ble.wanted, ble.sent], [[], []]);
    assert.equal(s.engine.status().ble.text, "Wartet auf sACN, Lampen sind frei");

    // Ausgabe aus
    s.sacn.active = true;
    s.engine.tick();
    assert.deepEqual(ble.wanted, [a.id]);
    await s.post("/api/settings", { enabled: false });
    s.engine.tick();
    assert.deepEqual(ble.wanted, []);
    assert.equal(s.engine.status().ble.text, "Ausgabe ist aus");

    // Blinken geht an die Bluetooth-Ausgabe, auch ohne Patch
    await s.post("/api/identify", { key: `ble:${b.id}` });
    assert.deepEqual(ble.identified, [b.id]);
  } finally {
    s.close();
  }
});

test("Ohne Bluetooth-Ausgabe gibt es weder Status noch Suche", async () => {
  const s = await serve();
  try {
    assert.equal(s.engine.status().ble, null);
    const r = await s.post("/api/ble/scan", {});
    assert.deepEqual([r.status, r.json.error], [409, "no_ble"]);
  } finally {
    s.close();
  }
});

// ------------------------------------- Über einen echten D-Bus mit nachgebautem BlueZ

const hasDbus = spawnSync("dbus-daemon", ["--version"]).status === 0;

test("Über einen echten D-Bus: suchen, verbinden, Farben schreiben", { skip: !hasDbus && "dbus-daemon ist nicht installiert" }, async () => {
  const dir = tempDir();
  const socket = path.join(dir, "bus");
  const address = `unix:path=${socket}`;
  const config = path.join(dir, "bus.conf");
  fs.writeFileSync(
    config,
    `<busconfig><type>session</type><listen>${address}</listen><auth>EXTERNAL</auth>` +
      `<policy context="default"><allow send_destination="*" eavesdrop="true"/><allow eavesdrop="true"/><allow own="*"/></policy></busconfig>`
  );
  const daemon = spawn("dbus-daemon", ["--config-file", config, "--nofork"], { stdio: "ignore" });
  let mock;
  const original = console.log;
  console.log = () => {};
  const ble = new BleOutput({ bluez: new Bluez({ address }) });
  try {
    for (let i = 0; i < 50 && !fs.existsSync(socket); i++) await sleep(50);
    mock = spawn(process.execPath, [path.join(__dirname, "..", "tools", "mock-bluez.js"), "--bus", address, "--lamps", "2", "--slow", "50"], { stdio: ["ignore", "pipe", "inherit"] });
    let output = "";
    mock.stdout.on("data", (chunk) => (output += chunk));
    for (let i = 0; i < 60 && !output.includes("läuft"); i++) await sleep(50);

    const found = await ble.scan(700);
    assert.deepEqual(found.lamps.map((l) => l.name), ["Dream~9988776655EE", "Triones:C10511000166", "QHM-VERSTECKT"]);
    assert.equal(found.others, 2);

    const lamp = { id: "a", address: "99:88:77:66:55:EE", name: "Dream" };
    for (let i = 0; i < 60; i++) {
      ble.update([lamp], new Set(["a"]));
      ble.send(lamp, 10, 200, 30);
      await sleep(20);
    }
    assert.deepEqual(ble.status("a"), { state: "ok", text: "Verbunden, Controller Dream" });

    // Was beim nachgebauten Gerät ankam, zeigt dessen Statusantwort.
    await ble.bluez.write(ble.lamps.get("a").writePath, Buffer.from([0xef, 0x01, 0x77]));
    await sleep(100);
    assert.deepEqual(ble.lamps.get("a").info.rgb, [10, 200, 30]);
    assert.equal(ble.lamps.get("a").info.on, true);

    ble.update([lamp], new Set());
    await sleep(150);
    assert.match(output, /Dream~9988776655EE: verbunden[\s\S]*eingeschaltet[\s\S]*getrennt/);
  } finally {
    console.log = original;
    await ble.shutdown();
    if (mock) mock.kill();
    daemon.kill();
  }
});

test("Home-Assistant-App: Zugriff auf den Bluetooth-Dienst ist angefordert", () => {
  const config = fs.readFileSync(path.join(__dirname, "..", "config.yaml"), "utf8");
  assert.match(config, /^host_dbus: true$/m);
});
