"use strict";
// Gemeinsames Gerüst für Tests der Schnittstelle: echter Speicher, echte Logik,
// Attrappen für Netzwerk und Geräte.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { Config } = require("../src/config");
const { Engine } = require("../src/engine");
const { createServer } = require("../src/web");

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "sacn2hue-test-"));
}

/**
 * Startet die Weboberfläche mit einer gekoppelten Bridge und zwei Bereichen.
 * @param {object} [options.wledApi] Attrappe für den Zugriff auf WLED-Geräte
 * @param {object} [options.dmx] Universum -> Uint8Array mit anliegenden Werten
 */
async function serve({ wledApi = null, dmx = {}, api = {}, ble = null, ha = null } = {}) {
  const config = new Config(tempDir());
  config.data.bridge = { ip: "10.0.0.2", name: "Bridge", id: "b" };
  config.data.areas = [
    { id: "buehne", name: "Bühne", channels: [{ id: 0, key: "lampe1", name: "Spot" }] },
    { id: "bar", name: "Bar", channels: [{ id: 0, key: "lampe9", name: "Pendel" }] },
  ];
  config.data.areaId = "buehne";
  config.changed();

  const sacn = {
    universes: [],
    active: true,
    setUniverses(u) { this.universes = [...u].sort((a, b) => a - b); },
    getDmx(u) { return dmx[u] ? { data: dmx[u], active: this.active } : null; },
    status: () => ({ universes: [] }),
  };
  const stream = {
    wanted: false, state: "idle", connected: false, frames: [],
    start() { this.wanted = true; this.state = "streaming"; this.connected = true; },
    stop() { this.wanted = false; this.state = "idle"; this.connected = false; return Promise.resolve(); },
    send(frame) { this.frames.push(frame); },
  };
  const sent = []; // was an WLED-Geräte ging: { device, pixels }
  const wled = { send: (device, pixels) => sent.push({ device, pixels: Uint8Array.from(pixels) }) };
  const engine = new Engine({ config, sacn, stream, api, wled, wledApi, ble, ha });
  engine._schedule = () => {}; // kein Zeitgeber: Tests rufen tick() selbst auf

  const restarts = []; // je Änderung: wurde ein Neuaufbau des Streams verlangt?
  const original = engine.configChanged.bind(engine);
  engine.configChanged = (options = {}) => {
    restarts.push(Boolean(options.restart));
    original(options);
  };

  const server = createServer({ config, engine, stream, api, wledApi, ble, ha, publicDir: path.join(__dirname, "..", "public"), version: "test" });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  const post = (urlPath, body = {}) =>
    new Promise((resolve, reject) => {
      const data = JSON.stringify(body);
      const req = http.request(
        { host: "127.0.0.1", port: server.address().port, path: urlPath, method: "POST",
          headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } },
        (res) => {
          let text = "";
          res.on("data", (c) => (text += c));
          res.on("end", () => resolve({ status: res.statusCode, json: JSON.parse(text) }));
        }
      );
      req.on("error", reject);
      req.end(data);
    });

  const get = (urlPath) =>
    new Promise((resolve, reject) => {
      http
        .get({ host: "127.0.0.1", port: server.address().port, path: urlPath }, (res) => {
          let text = "";
          res.on("data", (c) => (text += c));
          res.on("end", () => resolve({ status: res.statusCode, json: JSON.parse(text) }));
        })
        .on("error", reject);
    });

  const close = () => {
    clearTimeout(config._timer);
    server.close();
  };
  return { config, engine, sacn, stream, sent, restarts, post, get, close };
}

module.exports = { serve, tempDir };
