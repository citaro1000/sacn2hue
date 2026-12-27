"use strict";
// Einstellungen als JSON-Datei. Geschrieben wird über eine Zwischendatei,
// damit ein Stromausfall die Datei nicht halb beschrieben zurücklässt.

const fs = require("fs");
const path = require("path");

const DEFAULTS = {
  // { ip, id, name, username, clientkey, appId }
  bridge: null,
  // Zuletzt von der Bridge gelesene Entertainment-Bereiche. Bleiben gespeichert,
  // damit der Stream nach einem Neustart auch ohne erneute Abfrage starten kann.
  areas: [],
  areaId: null,
  // Schlüssel der Lampe -> { dim: {u,a}|null, rgb: {u,a}|null, shutter: {u,a}|null }
  patch: {},
  settings: {
    enabled: true,
    // "auto": Stream läuft nur, solange sACN anliegt. "always": läuft immer.
    mode: "auto",
    releaseSeconds: 5,
    fps: 50,
    // Shutter-Kanal: Nur DMX-Werte von "from" bis "to" lösen den Strobe aus.
    // In diesem Bereich steigt die Blitzfrequenz von minHz auf maxHz.
    strobe: { from: 11, to: 255, minHz: 1, maxHz: 10 },
  },
};

const FILE_NAME = "sacn2hue.json";
// Bis Version 1.1 hieß die Datei config.json. Home Assistant hält Dateien dieses
// Namens in App-Ordnern für App-Beschreibungen, deshalb der eigene Name.
const LEGACY_FILE_NAME = "config.json";

class Config {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, FILE_NAME);
    this.data = JSON.parse(JSON.stringify(DEFAULTS));
    this.rev = 1;
    this._timer = null;
  }

  load() {
    fs.mkdirSync(this.dir, { recursive: true });
    const legacy = path.join(this.dir, LEGACY_FILE_NAME);
    if (!fs.existsSync(this.file) && fs.existsSync(legacy)) {
      fs.renameSync(legacy, this.file);
      console.log(`Einstellungen umbenannt: ${LEGACY_FILE_NAME} heißt jetzt ${FILE_NAME}.`);
    }
    let raw;
    try {
      raw = fs.readFileSync(this.file, "utf8");
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
      return this;
    }
    try {
      const stored = JSON.parse(raw);
      this.data = {
        ...this.data,
        ...stored,
        settings: {
          ...DEFAULTS.settings,
          ...(stored.settings || {}),
          strobe: { ...DEFAULTS.settings.strobe, ...((stored.settings && stored.settings.strobe) || {}) },
        },
      };
    } catch (err) {
      // Kaputte Datei nicht überschreiben, sondern beiseitelegen.
      const backup = this.file + ".defekt-" + Date.now();
      fs.renameSync(this.file, backup);
      console.error(`Einstellungen unlesbar (${err.message}). Alte Datei liegt unter ${backup}.`);
    }
    return this;
  }

  /** Nach jeder Änderung aufrufen. Schreibt leicht verzögert und gebündelt. */
  changed() {
    this.rev += 1;
    if (this._timer) return;
    this._timer = setTimeout(() => {
      this._timer = null;
      this.saveNow();
    }, 300);
  }

  saveNow() {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    const tmp = this.file + ".tmp";
    try {
      const fd = fs.openSync(tmp, "w", 0o600);
      fs.writeSync(fd, JSON.stringify(this.data, null, 2));
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fs.renameSync(tmp, this.file);
    } catch (err) {
      console.error("Einstellungen konnten nicht gespeichert werden:", err.message);
    }
  }
}

module.exports = { Config, DEFAULTS };
