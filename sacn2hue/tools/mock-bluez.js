#!/usr/bin/env node
"use strict";
// Nachgebautes BlueZ mit ein paar Bluetooth-Lampen, zum Ausprobieren ohne
// Bluetooth. Es braucht einen eigenen D-Bus, denn auf dem Systembus gehört
// der Name org.bluez dem echten Dienst:
//
//   dbus-daemon --session --nofork --address=unix:path=/tmp/sacn2hue-bus &
//   node tools/mock-bluez.js --bus unix:path=/tmp/sacn2hue-bus
//   DBUS_SYSTEM_BUS_ADDRESS=unix:path=/tmp/sacn2hue-bus node src/index.js
//
//   --lamps N        Anzahl der Lampen (Voreinstellung 2)
//   --drop SEKUNDEN  trennt jede Verbindung nach dieser Zeit, wie eine Lampe außer Reichweite
//   --slow MS        Dauer des Verbindungsaufbaus (Voreinstellung 600)
//
// Die erste Lampe heißt wie ein echtes Gerät: Dream~9988776655EE. Dazu kommen
// zwei Geräte, die keine solchen Lampen sind, und eine Lampe, die BlueZ erst
// während einer Suche kennt.

const { DBus, DBusError, variant } = require("../src/dbus");
const { parseState } = require("../src/ledble");

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};
const BUS = option("--bus", process.env.DBUS_SYSTEM_BUS_ADDRESS);
const LAMPS = Math.max(1, Math.min(8, Number(option("--lamps", 2)) || 2));
const DROP_MS = Number(option("--drop", 0)) * 1000;
const SLOW_MS = Number(option("--slow", 600));
const QUIET = args.includes("--quiet");

const ADAPTER_PATH = "/org/bluez/hci0";
const uuid = (part) => `0000${part}-0000-1000-8000-00805f9b34fb`;
const NAMES = ["Dream~9988776655EE", "Triones:C10511000166", "LEDBLE-DE1254F9", "QHM-095F", "LEDBlue-C2AF4BD5", "Dream~0011223344AA", "Triones:B30200000459", "LEDBLE-00000001"];

/** Ein Gerät, wie BlueZ es führt. lamp: spricht das Protokoll der LED-Controller. */
function makeDevice(address, name, { lamp = true, hidden = false, rssi = -60 } = {}) {
  return {
    path: `${ADAPTER_PATH}/dev_${address.replace(/:/g, "_")}`,
    address, name, lamp, hidden, rssi,
    connected: false, resolved: false, notifying: false, seenUntil: 0,
    on: false, rgb: [0, 0, 0], writes: 0, dropTimer: null,
  };
}

const devices = [];
for (let i = 0; i < LAMPS; i++) {
  const address = i === 0 ? "99:88:77:66:55:EE" : `AA:BB:CC:00:00:${String(i).padStart(2, "0")}`;
  devices.push(makeDevice(address, NAMES[i], { rssi: -50 - i * 6 }));
}
devices.push(makeDevice("11:22:33:44:55:66", "ELK-BLEDOM", { lamp: false, rssi: -70 }));
devices.push(makeDevice("22:33:44:55:66:77", "Pixel 8", { lamp: false, rssi: -45 }));
devices.push(makeDevice("AA:BB:CC:00:00:99", "QHM-VERSTECKT", { hidden: true, rssi: -80 }));

let discovering = 0;
let bus;

// ------------------------------------------------------------ Objektbaum

function deviceProps(d) {
  const props = {
    Address: variant("s", d.address),
    AddressType: variant("s", "public"),
    Name: variant("s", d.name),
    Alias: variant("s", d.name),
    Adapter: variant("o", ADAPTER_PATH),
    Paired: variant("b", false),
    Connected: variant("b", d.connected),
    ServicesResolved: variant("b", d.resolved),
    ManufacturerData: variant("a{qv}", { 20808: variant("ay", Buffer.from("364656")) }),
    UUIDs: variant("as", d.lamp ? [uuid("ffd5"), uuid("ffd0")] : []),
  };
  // Die Empfangsstärke nennt BlueZ nur, solange eine Suche läuft.
  if (discovering > 0) props.RSSI = variant("n", d.rssi);
  return props;
}

/** GATT-Objekte einer verbundenen Lampe: je ein Dienst zum Schreiben und zum Benachrichtigen. */
function gattObjects(d) {
  if (!d.lamp || !d.resolved) return {};
  const service = (n, id) => ({
    "org.bluez.GattService1": { UUID: variant("s", uuid(id)), Device: variant("o", d.path), Primary: variant("b", true) },
  });
  const characteristic = (servicePath, id, flags) => ({
    "org.bluez.GattCharacteristic1": {
      UUID: variant("s", uuid(id)),
      Service: variant("o", servicePath),
      Value: variant("ay", Buffer.alloc(0)),
      Notifying: variant("b", false),
      Flags: variant("as", flags),
    },
  });
  return {
    [`${d.path}/service0010`]: service(0x10, "ffd5"),
    [`${d.path}/service0010/char0011`]: characteristic(`${d.path}/service0010`, "ffd9", ["write-without-response", "write"]),
    [`${d.path}/service0020`]: service(0x20, "ffd0"),
    [`${d.path}/service0020/char0021`]: characteristic(`${d.path}/service0020`, "ffd4", ["notify"]),
  };
}

// Wie BlueZ: Ein bei der Suche gesehenes Gerät bleibt danach noch 30 Sekunden bekannt.
function visible(d) {
  return !d.hidden || discovering > 0 || d.connected || Date.now() < d.seenUntil;
}

function managedObjects() {
  const out = {
    [ADAPTER_PATH]: {
      "org.bluez.Adapter1": {
        Address: variant("s", "9C:DA:3E:62:DD:6E"),
        Name: variant("s", "mock"),
        Powered: variant("b", true),
        Discovering: variant("b", discovering > 0),
      },
    },
  };
  for (const d of devices) {
    if (!visible(d)) continue;
    out[d.path] = { "org.bluez.Device1": deviceProps(d) };
    Object.assign(out, gattObjects(d));
  }
  return out;
}

function changed(path, iface, props) {
  bus.emitSignal({ path, interface: "org.freedesktop.DBus.Properties", member: "PropertiesChanged", signature: "sa{sv}as", body: [iface, props, []] });
}

function added(path, interfaces) {
  bus.emitSignal({ path: "/", interface: "org.freedesktop.DBus.ObjectManager", member: "InterfacesAdded", signature: "oa{sa{sv}}", body: [path, interfaces] });
}

function removed(path, interfaces) {
  bus.emitSignal({ path: "/", interface: "org.freedesktop.DBus.ObjectManager", member: "InterfacesRemoved", signature: "oas", body: [path, interfaces] });
}

// --------------------------------------------------------------- Geräte

function disconnect(d, why) {
  if (!d.connected) return;
  clearTimeout(d.dropTimer);
  const gatt = gattObjects(d);
  d.connected = false;
  d.resolved = false;
  d.notifying = false;
  for (const [path, interfaces] of Object.entries(gatt)) removed(path, Object.keys(interfaces));
  changed(d.path, "org.bluez.Device1", { Connected: variant("b", false), ServicesResolved: variant("b", false) });
  if (!QUIET) console.log(`${d.name}: getrennt${why ? " (" + why + ")" : ""}`);
}

async function connect(d) {
  if (d.connected) return;
  await new Promise((resolve) => setTimeout(resolve, SLOW_MS));
  d.connected = true;
  changed(d.path, "org.bluez.Device1", { Connected: variant("b", true) });
  // Die Dienste meldet BlueZ kurz nach der Verbindung.
  setTimeout(() => {
    if (!d.connected) return;
    d.resolved = true;
    for (const [path, interfaces] of Object.entries(gattObjects(d))) added(path, interfaces);
    changed(d.path, "org.bluez.Device1", { ServicesResolved: variant("b", true) });
  }, 150);
  if (DROP_MS > 0) d.dropTimer = setTimeout(() => disconnect(d, "außer Reichweite"), DROP_MS);
  if (!QUIET) console.log(`${d.name}: verbunden`);
}

function stateBytes(d) {
  return Buffer.from([0x66, 0x10, d.on ? 0x23 : 0x24, 0x41, 0x00, 0x01, ...d.rgb, 0x00, 0x03, 0x99]);
}

function write(d, data) {
  d.writes += 1;
  if (data.length === 7 && data[0] === 0x56 && data[6] === 0xaa) {
    d.rgb = [data[1], data[2], data[3]];
  } else if (data.length === 3 && data[0] === 0xcc && data[2] === 0x33) {
    d.on = data[1] === 0x23;
    if (!QUIET) console.log(`${d.name}: ${d.on ? "eingeschaltet" : "ausgeschaltet"}`);
  } else if (data.length === 3 && data[0] === 0xef && data[1] === 0x01 && data[2] === 0x77) {
    if (d.notifying) changed(`${d.path}/service0020/char0021`, "org.bluez.GattCharacteristic1", { Value: variant("ay", stateBytes(d)) });
  } else if (!QUIET) {
    console.log(`${d.name}: unbekannter Befehl ${data.toString("hex")}`);
  }
}

// --------------------------------------------------------------- Aufrufe

const fail = (name, message) => new DBusError(`org.bluez.Error.${name}`, message);

async function onCall(m) {
  const key = `${m.interface}.${m.member}`;
  if (m.path === "/" && key === "org.freedesktop.DBus.ObjectManager.GetManagedObjects") {
    return { signature: "a{oa{sa{sv}}}", body: [managedObjects()] };
  }
  if (m.path === ADAPTER_PATH) {
    if (key === "org.bluez.Adapter1.SetDiscoveryFilter") return {};
    if (key === "org.bluez.Adapter1.StartDiscovery") {
      discovering += 1;
      if (discovering === 1) {
        changed(ADAPTER_PATH, "org.bluez.Adapter1", { Discovering: variant("b", true) });
        // Geräte, die BlueZ erst jetzt sieht
        for (const d of devices.filter((x) => x.hidden)) setTimeout(() => discovering > 0 && added(d.path, { "org.bluez.Device1": deviceProps(d) }), 300);
      }
      return {};
    }
    if (key === "org.bluez.Adapter1.StopDiscovery") {
      if (discovering === 0) throw fail("Failed", "No discovery started");
      discovering -= 1;
      if (discovering === 0) {
        changed(ADAPTER_PATH, "org.bluez.Adapter1", { Discovering: variant("b", false) });
        for (const d of devices) {
          if (d.hidden) d.seenUntil = Date.now() + 30000;
          // Empfangsstärke entfällt mit dem Ende der Suche
          bus.emitSignal({ path: d.path, interface: "org.freedesktop.DBus.Properties", member: "PropertiesChanged", signature: "sa{sv}as", body: ["org.bluez.Device1", {}, ["RSSI"]] });
        }
      }
      return {};
    }
  }
  const device = devices.find((d) => m.path === d.path || m.path.startsWith(d.path + "/"));
  if (device && visible(device)) {
    if (m.path === device.path) {
      if (key === "org.bluez.Device1.Connect") {
        if (!device.lamp && device.name === "Pixel 8") throw fail("Failed", "le-connection-abort-by-local");
        await connect(device);
        return {};
      }
      if (key === "org.bluez.Device1.Disconnect") {
        disconnect(device);
        return {};
      }
      if (key === "org.freedesktop.DBus.Properties.Get" && m.body[0] === "org.bluez.Device1") {
        const value = deviceProps(device)[m.body[1]];
        if (!value) throw new DBusError("org.freedesktop.DBus.Error.InvalidArgs", `No such property '${m.body[1]}'`);
        return { signature: "v", body: [value] };
      }
    } else if (device.connected && device.resolved) {
      if (m.path.endsWith("/char0011") && key === "org.bluez.GattCharacteristic1.WriteValue") {
        write(device, m.body[0]);
        return {};
      }
      if (m.path.endsWith("/char0021") && key === "org.bluez.GattCharacteristic1.StartNotify") {
        device.notifying = true;
        return {};
      }
      if (m.path.endsWith("/char0021") && key === "org.bluez.GattCharacteristic1.StopNotify") {
        device.notifying = false;
        return {};
      }
    }
  }
  throw new DBusError("org.freedesktop.DBus.Error.UnknownObject", `Method "${m.member}" with signature "${m.signature}" on interface "${m.interface}" doesn't exist`);
}

// ------------------------------------------------------------------ Start

(async () => {
  if (!BUS) {
    console.error("Gib mit --bus die Adresse eines eigenen D-Bus an, zum Beispiel unix:path=/tmp/sacn2hue-bus.");
    process.exit(1);
  }
  bus = await DBus.connect(BUS);
  bus.onCall = onCall;
  await bus.requestName("org.bluez");
  bus.on("close", () => process.exit(0));
  console.log(`Nachgebautes BlueZ läuft mit ${LAMPS} ${LAMPS === 1 ? "Lampe" : "Lampen"}: ${devices.filter((d) => d.lamp && !d.hidden).map((d) => d.name).join(", ")}`);

  // Einmal pro Sekunde zeigen, was bei den verbundenen Lampen ankommt.
  setInterval(() => {
    const lines = devices
      .filter((d) => d.connected && d.lamp)
      .map((d) => {
        const line = `${d.name}: ${d.writes} Befehle/s, ${d.on ? "an" : "aus"}, Farbe ${d.rgb.join("/")}`;
        d.writes = 0;
        return line;
      });
    if (lines.length && !QUIET) console.log(lines.join(" | "));
  }, 1000);
})().catch((err) => {
  console.error(err.message);
  process.exit(1);
});

module.exports = { parseState };
