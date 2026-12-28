"use strict";
// Einstellungen als JSON-Datei. Geschrieben wird über eine Zwischendatei,
// damit ein Stromausfall die Datei nicht halb beschrieben zurücklässt.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { validStored, cleanTypes } = require("./mvr-import");

const DEFAULTS = {
  // { ip, id, name, username, clientkey, appId }
  bridge: null,
  // Zuletzt von der Bridge gelesene Entertainment-Bereiche. Bleiben gespeichert,
  // damit der Stream nach einem Neustart auch ohne erneute Abfrage starten kann.
  areas: [],

  // Zuletzt von der Bridge gelesene Szenen: { id, name, group }
  scenes: [],
  // Zuletzt aus Home Assistant gelesene Szenen, in derselben Form
  haScenes: [],

  // WLED-Geräte: { id, ip, name, count, udpPort, version, segments, grouping }.
  // Gelten wie die Bridge für alle Projekte.
  wled: [],

  // Von Hand eingetragene Kanalbelegungen von Fixture-Typen für den Import aus
  // grandMA3: "Typ\nModus" -> { dim, rgb, shutter } als Kanal im Gerät, 0 = fehlt.
  // Gelten für alle Projekte.
  types: {},

  // Bluetooth-Lampen: { id, address, name }. Gelten ebenfalls für alle Projekte.
  ble: [],

  // Projekte: { id, name, areaId, patch, strobe, fids, mvr, scene }. Eines ist immer gewählt.
  projects: [],
  projectId: null,

  // Arbeitsstand des gewählten Projekts. Das Programm liest und ändert nur
  // diese Felder; syncProject() trägt sie ins Projekt zurück.
  areaId: null,
  // Schlüssel der Lampe -> { dim: {u,a}|null, rgb: {u,a}|null, shutter: {u,a}|null }
  patch: {},
  // Schlüssel der Lampe -> Fixture-ID aus grandMA3, etwa "101" oder "21.3"
  fids: {},
  // Aus grandMA3 importierter Patch, siehe mvr-import.js. null: keiner geladen.
  mvr: null,
  // Szene der Bridge, die nach dem Freigeben der Lampen ausgelöst wird:
  // { id, name, group } oder null
  scene: null,
  // Szene aus Home Assistant, die nach dem Freigeben ausgelöst wird
  haScene: null,

  settings: {
    enabled: true,
    // "auto": Stream läuft nur, solange sACN anliegt. "always": läuft immer.
    mode: "auto",
    releaseSeconds: 5,
    fps: 50,
    // Shutter-Kanal: Nur DMX-Werte von "from" bis "to" lösen den Strobe aus.
    // In diesem Bereich steigt die Blitzfrequenz von minHz auf maxHz.
    // Gehört ebenfalls zum gewählten Projekt.
    strobe: { from: 11, to: 255, minHz: 1, maxHz: 10 },
  },
};

const FILE_NAME = "sacn2hue.json";
// Bis Version 1.1 hieß die Datei config.json. Home Assistant hält Dateien dieses
// Namens in App-Ordnern für App-Beschreibungen, deshalb der eigene Name.
const LEGACY_FILE_NAME = "config.json";

const MAX_PROJECTS = 100;
const MAX_NAME_LENGTH = 60;

const clone = (value) => JSON.parse(JSON.stringify(value));

/** Bringt eine gespeicherte Szene in Form; null, wenn sie unbrauchbar ist. */
function cleanScene(scene) {
  if (!scene || typeof scene !== "object" || typeof scene.id !== "string" || scene.id === "") return null;
  return { id: scene.id, name: String(scene.name || "Szene"), group: String(scene.group || "") };
}

class ProjectError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

class Config {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, FILE_NAME);
    this.data = clone(DEFAULTS);
    this.rev = 1;
    this._timer = null;
    this._initProjects();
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
        ...clone(DEFAULTS),
        ...stored,
        settings: {
          ...DEFAULTS.settings,
          ...(stored.settings || {}),
          strobe: { ...DEFAULTS.settings.strobe, ...((stored.settings && stored.settings.strobe) || {}) },
        },
      };
      this._initProjects();
    } catch (err) {
      // Kaputte Datei nicht überschreiben, sondern beiseitelegen.
      const backup = this.file + ".defekt-" + Date.now();
      fs.renameSync(this.file, backup);
      console.error(`Einstellungen unlesbar (${err.message}). Alte Datei liegt unter ${backup}.`);
      this.data = clone(DEFAULTS);
      this._initProjects();
    }
    return this;
  }

  // ------------------------------------------------------------- Projekte

  /**
   * Sorgt dafür, dass es mindestens ein Projekt gibt und eines gewählt ist.
   * Stände aus Versionen ohne Projekte werden zum ersten Projekt.
   */
  _initProjects() {
    const d = this.data;
    d.wled = (Array.isArray(d.wled) ? d.wled : []).filter(
      (w) => w && typeof w.id === "string" && typeof w.ip === "string" && Number.isInteger(w.count) && w.count > 0
    );
    for (const w of d.wled) {
      w.name = String(w.name || "WLED");
      w.segments = Array.isArray(w.segments) ? w.segments : [];
      w.grouping = { mode: "all", size: 10, ...(w.grouping || {}) };
      w.presets = (Array.isArray(w.presets) ? w.presets : []).filter((p) => p && Number.isInteger(p.id)).map((p) => ({ id: p.id, name: String(p.name || `Preset ${p.id}`) }));
      w.preset = w.preset && Number.isInteger(w.preset.id) ? { id: w.preset.id, name: String(w.preset.name || `Preset ${w.preset.id}`) } : null;
    }
    d.scenes = (Array.isArray(d.scenes) ? d.scenes : []).map(cleanScene).filter(Boolean);
    d.haScenes = (Array.isArray(d.haScenes) ? d.haScenes : []).map(cleanScene).filter(Boolean);
    d.types = cleanTypes(d.types);
    d.ble = (Array.isArray(d.ble) ? d.ble : [])
      .filter((b) => b && typeof b.id === "string" && typeof b.address === "string")
      .map((b) => ({ id: b.id, address: b.address, name: String(b.name || "Bluetooth-Lampe") }));
    if (!Array.isArray(d.projects)) d.projects = [];
    d.projects = d.projects.filter((p) => p && typeof p === "object" && typeof p.id === "string");
    for (const p of d.projects) {
      p.name = String(p.name || "Projekt").slice(0, MAX_NAME_LENGTH);
      p.areaId = typeof p.areaId === "string" ? p.areaId : null;
      p.patch = p.patch && typeof p.patch === "object" ? p.patch : {};
      p.strobe = { ...DEFAULTS.settings.strobe, ...(p.strobe || {}) };
      p.fids = p.fids && typeof p.fids === "object" ? p.fids : {};
      p.mvr = validStored(p.mvr) ? p.mvr : null;
      p.scene = cleanScene(p.scene);
      p.haScene = cleanScene(p.haScene);
    }
    if (d.projects.length === 0) {
      d.projects.push({
        id: crypto.randomBytes(4).toString("hex"),
        name: "Projekt 1",
        areaId: d.areaId,
        patch: d.patch,
        strobe: d.settings.strobe,
        fids: {},
        mvr: null,
        scene: null,
        haScene: null,
      });
    }
    if (!d.projects.some((p) => p.id === d.projectId)) d.projectId = d.projects[0].id;
    this._useProject(this.activeProject());
  }

  activeProject() {
    return this.data.projects.find((p) => p.id === this.data.projectId);
  }

  /** Macht ein Projekt zum Arbeitsstand. */
  _useProject(project) {
    const d = this.data;
    d.projectId = project.id;
    d.areaId = project.areaId;
    d.patch = project.patch;
    d.settings.strobe = project.strobe;
    d.fids = project.fids;
    d.mvr = project.mvr;
    d.scene = project.scene;
    d.haScene = project.haScene;
  }

  /** Trägt den Arbeitsstand ins gewählte Projekt zurück. */
  syncProject() {
    const d = this.data;
    const project = this.activeProject();
    project.areaId = d.areaId;
    project.patch = d.patch;
    project.strobe = d.settings.strobe;
    project.fids = d.fids;
    project.mvr = d.mvr;
    project.scene = d.scene;
    project.haScene = d.haScene;
  }

  _checkName(name, exceptId) {
    const clean = String(name == null ? "" : name).trim().replace(/\s+/g, " ");
    if (clean === "") throw new ProjectError("bad_name", "Gib dem Projekt einen Namen.");
    if (clean.length > MAX_NAME_LENGTH) {
      throw new ProjectError("bad_name", `Der Name darf höchstens ${MAX_NAME_LENGTH} Zeichen haben.`);
    }
    const taken = this.data.projects.some((p) => p.id !== exceptId && p.name.toLowerCase() === clean.toLowerCase());
    if (taken) throw new ProjectError("name_taken", `Ein Projekt namens „${clean}“ gibt es schon.`);
    return clean;
  }

  _find(id) {
    const project = this.data.projects.find((p) => p.id === id);
    if (!project) throw new ProjectError("no_project", "Dieses Projekt gibt es nicht mehr.");
    return project;
  }

  /** Wechselt das Projekt. Der bisherige Stand bleibt in seinem Projekt erhalten. */
  selectProject(id) {
    const project = this._find(id);
    this.syncProject();
    this._useProject(project);
    return project;
  }

  /**
   * Legt ein Projekt an und wechselt dorthin.
   * @param {boolean} copy true: Bereich, Patch, Strobe, Fixture-IDs und den
   *   Import aus grandMA3 des aktuellen Projekts übernehmen. false: leerer
   *   Patch ohne Fixture-IDs. Bereich, Strobe-Einstellungen und die Szene nach
   *   dem Freigeben bleiben in beiden Fällen.
   */
  createProject(name, copy) {
    if (this.data.projects.length >= MAX_PROJECTS) {
      throw new ProjectError("too_many", `Mehr als ${MAX_PROJECTS} Projekte gehen nicht. Lösch eines, das du nicht mehr brauchst.`);
    }
    const clean = this._checkName(name);
    this.syncProject();
    const current = this.activeProject();
    const project = {
      id: crypto.randomBytes(4).toString("hex"),
      name: clean,
      areaId: current.areaId,
      patch: copy ? clone(current.patch) : {},
      strobe: clone(current.strobe),
      fids: copy ? clone(current.fids) : {},
      mvr: copy ? clone(current.mvr) : null,
      scene: clone(current.scene),
      haScene: clone(current.haScene),
    };
    this.data.projects.push(project);
    this._useProject(project);
    return project;
  }

  renameProject(id, name) {
    const project = this._find(id);
    project.name = this._checkName(name, id);
    return project;
  }

  /** Löscht ein Projekt. War es gewählt, rückt das benachbarte nach. */
  deleteProject(id) {
    const d = this.data;
    const index = d.projects.indexOf(this._find(id));
    if (d.projects.length === 1) {
      throw new ProjectError("last_project", "Das letzte Projekt lässt sich nicht löschen. Leg vorher ein neues an.");
    }
    this.syncProject();
    d.projects.splice(index, 1);
    if (d.projectId === id) this._useProject(d.projects[Math.min(index, d.projects.length - 1)]);
  }

  // ------------------------------------------------------------ Speichern

  /** Nach jeder Änderung aufrufen. Schreibt leicht verzögert und gebündelt. */
  changed() {
    this.syncProject();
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
    this.syncProject();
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

module.exports = { Config, DEFAULTS, ProjectError, cleanScene };
