#!/usr/bin/env node
"use strict";
// Simuliertes WLED-Gerät zum Ausprobieren ohne Hardware.
// Beantwortet die JSON-Abfragen von sacn2hue und nimmt Echtzeit-Daten per UDP
// an (Formate DRGB und DNRGB).
//
//   node tools/mock-wled.js                       60 LEDs, Weboberfläche auf Port 8081, UDP auf 21324
//   node tools/mock-wled.js --leds 150 --name "Strip Bar" --port 8082 --udp-port 21325
//   node tools/mock-wled.js --segments 0-20,20-40,40-60
//
// In sacn2hue dann als Geräteadresse 127.0.0.1:8081 eintragen.

const http = require("http");
const dgram = require("dgram");

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf("--" + name);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};
const PORT = Number(opt("port", 8081));
const UDP_PORT = Number(opt("udp-port", 21324));
const LEDS = Number(opt("leds", 60));
const NAME = opt("name", "Simulierter Strip");
const QUIET = args.includes("--quiet");
const SEGMENTS = opt("segments", `0-${LEDS}`)
  .split(",")
  .map((part, id) => {
    const [start, stop] = part.split("-").map(Number);
    return { id, start, stop, len: stop - start, on: true, bri: 255, n: `Abschnitt ${id + 1}` };
  });

const pixels = new Uint8Array(LEDS * 3);
let live = false;
let liveUntil = 0;
let lastPacket = 0;
// Führt gerade das Pult den Strip? Wie bei WLED endet das von selbst, wenn keine Daten mehr kommen.
const isLive = () => live && Date.now() <= liveUntil;
let packets = 0;
let flashes = 0;
let firstLit = false;

const info = () => ({
  ver: "0.15.0",
  leds: { count: LEDS, rgbw: false, fps: 0, pwr: 0, maxpwr: 0, maxseg: 32 },
  name: NAME,
  udpport: UDP_PORT,
  live: isLive(),
  arch: "simuliert",
  mac: "000000000000",
});
let preset = -1;
const state = () => ({ on: true, bri: 255, ps: preset, seg: SEGMENTS });
const PRESETS = {
  0: {},
  1: { n: "Abendlicht", on: true, bri: 120, seg: [{ col: [[255, 140, 40]] }] },
  2: { n: "Putzlicht", on: true, bri: 255, seg: [{ col: [[255, 255, 255]] }] },
  5: { on: true, bri: 60 },
  7: { n: "Aus", on: false },
};

http
  .createServer((req, res) => {
    const routes = { "/json/info": info, "/json/state": state, "/json/si": () => ({ state: state(), info: info() }), "/json": () => ({ state: state(), info: info() }), "/presets.json": () => PRESETS };
    const url = req.url.split("?")[0];
    if (req.method === "POST" && (url === "/json/state" || url === "/json")) {
      // Wie WLED: Ein Stück des Zustands kommt als JSON, hier zählt nur das Preset.
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        let body = {};
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        } catch (_) {}
        if (Number.isInteger(body.ps)) {
          if (!PRESETS[body.ps] || body.ps === 0) {
            res.writeHead(200, { "Content-Type": "application/json" });
            return res.end(JSON.stringify({ error: 4 }));
          }
          preset = body.ps;
          const since = lastPacket ? `, ${((Date.now() - lastPacket) / 1000).toFixed(1).replace(".", ",")} s nach dem letzten Paket` : "";
          console.log(`Preset ${preset} abgerufen: ${PRESETS[preset].n || "ohne Namen"}${since}${isLive() ? " (der Strip gehört noch dem Pult)" : ""}`);
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ success: true }));
      });
      return;
    }
    const make = routes[url];
    if (!make) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(make()));
  })
  .listen(PORT, () => {
    console.log(`Simuliertes WLED „${NAME}“ mit ${LEDS} LEDs. Adresse für sacn2hue: 127.0.0.1:${PORT}`);
  });

const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
socket.on("message", (msg) => {
  const protocol = msg[0];
  let start, data;
  if (protocol === 2) {
    start = 0;
    data = msg.subarray(2); // DRGB
  } else if (protocol === 4) {
    start = msg.readUInt16BE(2);
    data = msg.subarray(4); // DNRGB
  } else return;

  // Wie das echte WLED: Beim Eintritt in den Echtzeit-Betrieb ist der Strip schwarz.
  if (!live) pixels.fill(0);
  live = true;
  lastPacket = Date.now();
  liveUntil = msg[1] === 255 ? Infinity : Date.now() + msg[1] * 1000;
  const n = Math.min(Math.floor(data.length / 3), LEDS - start);
  if (n > 0) pixels.set(data.subarray(0, n * 3), start * 3);
  packets += 1;

  const lit = pixels[0] + pixels[1] + pixels[2] > 0;
  if (lit && !firstLit) flashes += 1;
  firstLit = lit;
});
socket.bind(UDP_PORT);

/** Fasst gleichfarbige Nachbarn zusammen: "0–9 255/0/0  10–19 0/0/255". */
function runs() {
  const out = [];
  let from = 0;
  for (let i = 1; i <= LEDS; i++) {
    const same = i < LEDS && pixels[i * 3] === pixels[from * 3] && pixels[i * 3 + 1] === pixels[from * 3 + 1] && pixels[i * 3 + 2] === pixels[from * 3 + 2];
    if (same) continue;
    out.push(`${from}–${i - 1} ${pixels[from * 3]}/${pixels[from * 3 + 1]}/${pixels[from * 3 + 2]}`);
    from = i;
  }
  return out.length > 8 ? out.slice(0, 8).join("  ") + `  … (${out.length} Abschnitte)` : out.join("  ");
}

setInterval(() => {
  if (live && Date.now() > liveUntil) {
    live = false;
    if (!QUIET) console.log("Keine Daten mehr: Der Strip gehört wieder WLED.");
  }
  if (!QUIET && packets > 0) {
    const strobe = flashes >= 2 ? `  LED 0 blitzt ${flashes}/s` : "";
    console.log(`${String(packets).padStart(3)} Pakete/s  ${runs()}${strobe}`);
  }
  packets = 0;
  flashes = 0;
}, 1000);

process.on("SIGINT", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));
