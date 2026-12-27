#!/usr/bin/env node
"use strict";
// Kleiner sACN-Testsender. Schickt ein Muster für Lampen mit je vier Kanälen
// (Dimmer, Rot, Grün, Blau) ab Kanal 1. Mit --shutter sind es fünf Kanäle:
// der fünfte ist der Shutter und bekommt den angegebenen festen Wert.
//
//   node tools/sacn-send.js --host 192.168.0.50      direkt an den Pi (Unicast)
//   node tools/sacn-send.js                          per Multicast ins Netz
//
// Optionen:
//   --universe 1     Universum
//   --lamps 6        Anzahl Lampen
//   --mode rainbow   rainbow | chase | full | off
//   --fps 40         Pakete pro Sekunde
//   --priority 100   sACN-Priorität
//   --seconds 0      nach so vielen Sekunden beenden (0 = läuft, bis Strg+C)
//   --shutter 200    fünf Kanäle je Lampe, Shutter-Kanal steht auf diesem Wert

const dgram = require("dgram");
const crypto = require("crypto");
const { buildPacket, multicastAddress, SACN_PORT } = require("../src/sacn");

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf("--" + name);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};

const universe = Number(opt("universe", 1));
const lamps = Number(opt("lamps", 6));
const mode = opt("mode", "rainbow");
const fps = Number(opt("fps", 40));
const priority = Number(opt("priority", 100));
const seconds = Number(opt("seconds", 0));
const shutter = opt("shutter", null);
const footprint = shutter === null ? 4 : 5;
const host = opt("host", multicastAddress(universe));

function hsv(h, s, v) {
  const f = (n) => {
    const k = (n + h * 6) % 6;
    return Math.round(255 * (v - v * s * Math.max(0, Math.min(k, 4 - k, 1))));
  };
  return [f(5), f(3), f(1)];
}

function pattern(t) {
  const slots = new Uint8Array(512);
  for (let i = 0; i < lamps && (i + 1) * footprint <= 512; i++) {
    let dim = 255, rgb = [255, 255, 255];
    if (mode === "rainbow") {
      rgb = hsv((t / 8 + i / lamps) % 1, 1, 1);
      dim = Math.round(155 + 100 * Math.sin(t * 1.5 + i));
    } else if (mode === "chase") {
      dim = Math.floor(t * 2) % lamps === i ? 255 : 0;
      rgb = [255, 180, 90];
    } else if (mode === "off") {
      dim = 0;
    }
    slots.set([dim, ...rgb], i * footprint);
    if (shutter !== null) slots[i * footprint + 4] = Number(shutter);
  }
  return slots;
}

const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
const cid = crypto.randomBytes(16);
let sequence = 0;
const started = Date.now();

socket.bind(() => {
  const layout = shutter === null ? "4 Kanäle je Lampe" : `5 Kanäle je Lampe, Shutter auf ${shutter}`;
  console.log(`Sende „${mode}“ für ${lamps} Lampen (${layout}) auf Universum ${universe} an ${host}:${SACN_PORT}. Ende mit Strg+C.`);
  const timer = setInterval(() => {
    const t = (Date.now() - started) / 1000;
    if (seconds > 0 && t >= seconds) {
      clearInterval(timer);
      // Sauber abmelden, damit Empfänger die Quelle sofort vergessen.
      const bye = buildPacket({ universe, slots: new Uint8Array(512), name: "sacn2hue Testsender", priority, sequence: sequence++, cid, options: 0x40 });
      socket.send(bye, SACN_PORT, host, () => socket.close());
      return;
    }
    const packet = buildPacket({ universe, slots: pattern(t), name: "sacn2hue Testsender", priority, sequence: sequence++, cid });
    socket.send(packet, SACN_PORT, host);
  }, 1000 / fps);
});
