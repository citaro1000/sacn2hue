#!/usr/bin/env node
"use strict";
// sacn2hue: empfängt sACN und steuert damit Philips-Hue-Lampen über den
// Entertainment-Stream der Hue Bridge.

const path = require("path");
const { Config } = require("./config");
const { SacnReceiver } = require("./sacn");
const { HueStream } = require("./hue-stream");
const { Engine } = require("./engine");
const { createServer } = require("./web");
const api = require("./hue-api");
const wledApi = require("./wled");
const { WledOutput } = wledApi;
const { BleOutput } = require("./ble");
const { createHa } = require("./ha");
const { version } = require("../package.json");

const PORT = Number(process.env.PORT) || 8080;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "..", "data");
const PUBLIC_DIR = path.join(__dirname, "..", "public");
// Kommagetrennte Liste von Adressen, die die Weboberfläche aufrufen dürfen. Leer: alle.
const ALLOW_FROM = (process.env.ALLOW_FROM || "").split(",").map((s) => s.trim()).filter(Boolean);

const config = new Config(DATA_DIR).load();
const sacn = new SacnReceiver();
const stream = new HueStream();
const wled = new WledOutput();
// Bluetooth-Lampen. Mit dem Bluetooth-Dienst spricht sacn2hue erst, wenn
// Lampen eingerichtet sind oder gesucht wird.
const ble = new BleOutput();
// Home Assistant für die Szene nach dem Freigeben; null, wenn kein Zugang da ist.
const ha = createHa();
const engine = new Engine({ config, sacn, stream, api, wled, wledApi, ble, ha });

stream.on("state", (state, message) => {
  console.log(`Hue-Stream: ${state}${message ? " – " + message : ""}`);
});

sacn.start();
engine.start();

// Regelmäßig nachsehen, ob die WLED-Geräte erreichbar sind und sich verändert haben.
engine.pollWled();
setInterval(() => engine.pollWled(), 15000).unref();

const server = createServer({ config, engine, stream, api, wledApi, ble, ha, publicDir: PUBLIC_DIR, version, allowFrom: ALLOW_FROM });
server.on("error", (err) => {
  if (err.code === "EADDRINUSE") console.error(`Port ${PORT} ist belegt. Setz PORT auf einen freien Port.`);
  else if (err.code === "EACCES") console.error(`Port ${PORT} darf dieser Benutzer nicht öffnen. Nimm einen Port über 1024.`);
  else console.error("Weboberfläche:", err.message);
  process.exit(1);
});
server.listen(PORT, () => {
  console.log(`sacn2hue ${version} läuft. Weboberfläche auf Port ${PORT}, Einstellungen in ${config.file}`);
  if (ALLOW_FROM.length) console.log(`Die Weboberfläche nimmt nur Anfragen von ${ALLOW_FROM.join(", ")} an.`);
});

// Die Lampenliste beim Start auffrischen. Klappt das nicht, weil die Bridge
// noch hochfährt, gilt weiter der gespeicherte Stand.
async function refreshAreas(attempt = 1) {
  const d = config.data;
  if (!d.bridge) return;
  try {
    engine.setAreas(await api.getAreas(d.bridge));
    // Szenen für die Auswahl „Szene nach dem Freigeben“
    d.scenes = await api.getScenes(d.bridge);
    config.changed();
  } catch (err) {
    if (err.code === "unauthorized" || attempt >= 6) return;
    setTimeout(() => refreshAreas(attempt + 1), 10000).unref();
  }
}
refreshAreas();

// Szenen aus Home Assistant und Presets der WLED-Geräte einmal beim Start lesen.
// Scheitert das, gilt der gespeicherte Stand; in der Oberfläche lässt es sich wiederholen.
(async () => {
  if (ha) {
    try {
      config.data.haScenes = await ha.getScenes();
      config.changed();
    } catch (err) {
      console.log(`Home Assistant: Szenen nicht gelesen. ${err.message}`);
    }
  }
  for (const device of config.data.wled) await engine.refreshPresets(device).catch(() => {});
})();

let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  console.log("Beende, gebe die Lampen frei …");
  const timeout = setTimeout(() => process.exit(0), 4000);
  try {
    await engine.shutdown();
    config.saveNow();
  } finally {
    clearTimeout(timeout);
    process.exit(0);
  }
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
