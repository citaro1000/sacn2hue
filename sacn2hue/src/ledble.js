"use strict";
// Bluetooth-Lampen der Familie, die die Bibliothek led-ble anspricht:
// einfache LED-Controller und Birnen, die sich im Funk als „Triones:“,
// „LEDBLE-“, „LEDBlue-“, „QHM-“ oder „Dream~“ melden. Alle Modelle aus deren
// Modell-Liste sprechen dasselbe Protokoll (in flux_led heißt es
// LEDENET_ORIGINAL_RGBW); unbekannte Modelle behandelt led-ble genauso.

const base = (part) => `0000${part}-0000-1000-8000-00805f9b34fb`;

// Characteristic zum Schreiben und die für Benachrichtigungen; es gilt die
// erste, die das Gerät hat. Reihenfolge wie in led-ble.
const WRITE_UUIDS = ["ff01", "ffd5", "ffd9", "ffe9", "ffe5"].map(base);
const NOTIFY_UUIDS = ["ff02", "ffd0", "ffd4", "ffe0", "ffe4"].map(base);

const NAME_PREFIXES = ["Triones:", "LEDBLE-", "LEDBlue-", "QHM-", "Dream~"];

// Modellnummer (zweites Byte der Statusantwort) -> Beschreibung
const MODELS = {
  0x04: "Controller RGB&W",
  0x10: "Controller Dream",
  0x15: "Bulb RGB/W",
  0x54: "Controller RGB&W",
  0xe3: "Controller RGB/W",
};

const STATE_QUERY = Buffer.from([0xef, 0x01, 0x77]);

const byte = (n) => Math.max(0, Math.min(255, Math.round(Number(n) || 0)));

/** Farbe setzen. Der Weißkanal bleibt aus, 0xF0 heißt: nur die Farben schreiben. */
function colorCommand(r, g, b) {
  return Buffer.from([0x56, byte(r), byte(g), byte(b), 0x00, 0xf0, 0xaa]);
}

function powerCommand(on) {
  return Buffer.from([0xcc, on ? 0x23 : 0x24, 0x33]);
}

/** Meldet sich das Gerät mit einem Namen, den led-ble kennt? */
function isKnownName(name) {
  return NAME_PREFIXES.some((prefix) => String(name || "").startsWith(prefix));
}

/**
 * Liest die Antwort auf die Statusabfrage.
 * @returns {null|{model:number, description:string, on:boolean, rgb:number[], version:number}}
 */
function parseState(data) {
  if (!data || data.length < 11) return null;
  return {
    model: data[1],
    description: MODELS[data[1]] || "Unbekanntes Modell",
    on: data[2] === 0x23,
    rgb: [data[6], data[7], data[8]],
    version: data[10],
  };
}

/** Prüft eine Bluetooth-Adresse und schreibt sie einheitlich: AA:BB:CC:DD:EE:FF. */
function cleanAddress(text) {
  const hex = String(text == null ? "" : text).trim().replace(/[:\-\s.]/g, "");
  if (!/^[0-9a-fA-F]{12}$/.test(hex)) return null;
  return hex.toUpperCase().match(/../g).join(":");
}

module.exports = { WRITE_UUIDS, NOTIFY_UUIDS, NAME_PREFIXES, MODELS, STATE_QUERY, colorCommand, powerCommand, isKnownName, parseState, cleanAddress };
