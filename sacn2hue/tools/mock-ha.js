#!/usr/bin/env node
"use strict";
// Nachgebautes Home Assistant mit ein paar Szenen, zum Ausprobieren der
// „Szene aus Home Assistant“ ohne Home Assistant.
//
//   node tools/mock-ha.js [--port 8124]
//   HA_URL=http://127.0.0.1:8124 HA_TOKEN=test node src/index.js

const http = require("http");

const args = process.argv.slice(2);
const i = args.indexOf("--port");
const PORT = Number(i >= 0 ? args[i + 1] : 8124);
const TOKEN = "test";

const SCENES = [
  ["scene.saal_hell", "Saal hell"],
  ["scene.bar_abend", "Bar Abend"],
  ["scene.alles_aus", "Alles aus"],
];

http
  .createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (req.headers.authorization !== `Bearer ${TOKEN}`) {
        res.writeHead(401).end("401: Unauthorized");
        return;
      }
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      } catch (_) {}
      if (req.method === "POST" && req.url === "/api/template") {
        // Ausgewertet wird hier nur die Vorlage, die sacn2hue schickt: alle Szenen.
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(SCENES.map(([id, name]) => `${id}\t${name}`).join("\n"));
        return;
      }
      if (req.method === "POST" && req.url === "/api/services/scene/turn_on") {
        const scene = SCENES.find(([id]) => id === body.entity_id);
        console.log(scene ? `Szene ausgelöst: ${scene[1]}` : `Unbekannte Szene verlangt: ${body.entity_id}`);
        res.writeHead(scene ? 200 : 400, { "Content-Type": "application/json" });
        res.end("[]");
        return;
      }
      res.writeHead(404).end("404: Not Found");
    });
  })
  .listen(PORT, "127.0.0.1", () => {
    console.log(`Nachgebautes Home Assistant läuft. sacn2hue dafür starten mit HA_URL=http://127.0.0.1:${PORT} HA_TOKEN=${TOKEN}`);
  });
