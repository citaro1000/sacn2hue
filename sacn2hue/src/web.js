"use strict";
// Weboberfläche: liefert die Seite aus und nimmt Änderungen entgegen.

const http = require("http");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { checkAddress, nextAddress, MAX_UNIVERSE } = require("../public/address");
const { ProjectError } = require("./config");
const { WledError, newDevice, checkGrouping } = require("./wled");
const { cleanAddress } = require("./ledble");
const { ImportError, checkImport, checkFid, sequence, overview, applyImport, applyType, listFixtures, checkLayout, typeKey } = require("./mvr-import");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};

// Kanalbelegungen für „Fortlaufend patchen“
const AUTO_LAYOUTS = {
  rgb: { size: 3, make: (u, a) => ({ dim: null, rgb: { u, a }, shutter: null }) },
  dimrgb: { size: 4, make: (u, a) => ({ dim: { u, a }, rgb: { u, a: a + 1 }, shutter: null }) },
  dimrgbshutter: {
    size: 5,
    make: (u, a) => ({ dim: { u, a }, rgb: { u, a: a + 1 }, shutter: { u, a: a + 4 } }),
  },
};

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/**
 * @param {string[]} [allowFrom] Sind hier Adressen genannt, nimmt der Server nur
 *   Anfragen von ihnen an. Als Home-Assistant-App ist das die Adresse des
 *   Ingress, damit die Oberfläche nur über Home Assistant erreichbar ist.
 */
function createServer({ config, engine, stream, api, wledApi = null, ble = null, ha = null, publicDir, version, allowFrom = [] }) {
  const clients = new Set();
  const refused = new Map(); // Absender -> Zeitpunkt der letzten Protokollzeile

  function state() {
    const d = config.data;
    return {
      version,
      rev: config.rev,
      bridge: d.bridge ? { ip: d.bridge.ip, name: d.bridge.name, id: d.bridge.id } : null,
      areas: d.areas.map((a) => ({
        id: a.id,
        name: a.name,
        channels: a.channels.map((c) => ({ id: c.id, key: c.key, name: c.name })),
      })),
      // Alles, was sich patchen lässt: Hue-Lampen und WLED-Gruppen, gruppiert wie in der Liste
      fixtures: engine.fixtureGroups(),
      wled: d.wled.map((w) => ({
        id: w.id,
        ip: w.ip,
        name: w.name,
        count: w.count,
        grouping: w.grouping,
        // Presets des Geräts und das, das nach dem Freigeben abgerufen wird
        presets: w.presets || [],
        preset: w.preset || null,
        segments: w.segments.length,
        groups: engine.wledGroups(w).length,
      })),
      ble: d.ble,
      // Szenen der Bridge und die, die nach dem Freigeben ausgelöst wird
      scenes: d.scenes,
      scene: d.scene,
      // Home Assistant: erreichbar? Dazu seine Szenen und die gewählte.
      ha: { available: Boolean(ha), scenes: d.haScenes, scene: d.haScene },
      projects: d.projects.map((p) => ({ id: p.id, name: p.name })),
      projectId: d.projectId,
      areaId: d.areaId,
      patch: d.patch,
      // Fixture-IDs der Lampen und der Abgleich mit dem Import aus grandMA3
      fids: d.fids,
      mvr: d.mvr ? overview(d.mvr, d.fids, engine.fixtureGroups().flatMap((g) => g.items), d.patch, d.types) : null,
      settings: {
        enabled: d.settings.enabled,
        mode: d.settings.mode,
        releaseSeconds: d.settings.releaseSeconds,
        strobe: d.settings.strobe,
      },
      status: engine.status(),
      live: engine.live,
    };
  }

  function requireBridge() {
    if (!config.data.bridge) throw new ApiError(409, "no_bridge", "Es ist keine Bridge gekoppelt.");
    return config.data.bridge;
  }

  /**
   * Die Geräte, auf die sich eine Sammelaktion bezieht.
   * @param {string} [scope] "all" oder die Kennung einer Gruppe aus fixtureGroups()
   */
  function fixturesIn(scope) {
    const groups = engine.fixtureGroups();
    const chosen = !scope || scope === "all" ? groups : groups.filter((g) => g.id === scope);
    const items = chosen.flatMap((g) => g.items);
    if (!items.length) {
      throw new ApiError(409, "nothing_to_patch", "Hier gibt es noch nichts zu patchen. Koppel eine Bridge oder füg ein WLED-Gerät hinzu.");
    }
    return items;
  }

  function wledFailure(err) {
    if (err instanceof WledError) return new ApiError(err.code === "unreachable" || err.code === "not_wled" ? 502 : 409, err.code, err.message);
    return err;
  }

  function findWled(id) {
    const device = config.data.wled.find((w) => w.id === id);
    if (!device) throw new ApiError(404, "no_device", "Dieses WLED-Gerät gibt es nicht mehr.");
    return device;
  }

  function hueFailure(err) {
    if (err instanceof ApiError) return err;
    if (err.code === "link_button") return new ApiError(409, err.code, err.message);
    return new ApiError(502, err.code || "bridge", err.message);
  }

  async function loadAreas() {
    engine.setAreas(await api.getAreas(config.data.bridge));
    // Die Szenen gleich mitlesen. Scheitert das, bleibt die bisherige Liste.
    try {
      await loadScenes();
    } catch (_) {}
  }

  async function loadScenes() {
    config.data.scenes = await api.getScenes(config.data.bridge);
    config.changed();
  }

  /**
   * Führt eine Änderung an den Projekten aus. Danach gilt der Arbeitsstand des
   * gewählten Projekts; wechselt dabei der Bereich, baut sich der Stream neu auf.
   */
  function projectChange(action) {
    const d = config.data;
    const before = d.areaId;
    try {
      action();
    } catch (err) {
      if (err instanceof ProjectError) {
        throw new ApiError(err.code === "no_project" ? 404 : 409, err.code, err.message);
      }
      throw err;
    }
    engine.sceneNote = null;
    engine.haNote = null;
    // Ein Projekt kann auf einen Bereich zeigen, den es auf der Bridge nicht mehr gibt.
    if (d.areas.length && !d.areas.some((a) => a.id === d.areaId)) d.areaId = d.areas[0].id;
    engine.configChanged({ restart: d.areaId !== before });
    return state();
  }

  function importFailure(err) {
    return err instanceof ImportError ? new ApiError(400, err.code, err.message) : err;
  }

  function requireImport() {
    if (!config.data.mvr) throw new ApiError(409, "no_import", "Lad zuerst eine MVR-Datei aus grandMA3.");
    return config.data.mvr;
  }

  function readAddress(value, footprint, label) {
    if (value === null) return null;
    try {
      return checkAddress(value, footprint);
    } catch (err) {
      throw new ApiError(400, "bad_address", `${label}: ${err.message}`);
    }
  }

  const routes = {
    "GET /api/state": async () => state(),

    // Derselbe Live-Stand wie im Ereignisstrom, zum Abfragen.
    "GET /api/live": async () => ({ rev: config.rev, status: engine.status(), live: engine.live }),

    "POST /api/bridge/discover": async () => ({ bridges: await api.discover() }),

    "POST /api/bridge/pair": async (body) => {
      const ip = String(body.ip || "").trim();
      if (!/^[A-Za-z0-9.-]{1,253}(:\d{1,5})?$/.test(ip)) {
        throw new ApiError(400, "bad_ip", "Gib die IP-Adresse der Bridge an, zum Beispiel 192.168.0.20.");
      }
      let bridge;
      try {
        bridge = await api.pair(ip);
      } catch (err) {
        throw hueFailure(err);
      }
      await stream.stop();
      config.data.bridge = bridge;
      config.data.areas = [];
      try {
        await loadAreas();
      } catch (_) {
        engine.configChanged({ restart: true });
      }
      config.saveNow();
      return state();
    },

    "POST /api/bridge/unpair": async () => {
      await stream.stop();
      config.data.bridge = null;
      config.data.areas = [];
      config.data.areaId = null;
      config.data.scenes = [];
      config.data.scene = null;
      engine.sceneNote = null;
      engine.configChanged();
      config.saveNow();
      return state();
    },

    "POST /api/areas/refresh": async () => {
      requireBridge();
      try {
        await loadAreas();
      } catch (err) {
        throw hueFailure(err);
      }
      return state();
    },

    "POST /api/area": async (body) => {
      requireBridge();
      if (!config.data.areas.some((a) => a.id === body.id)) {
        throw new ApiError(400, "bad_area", "Diesen Bereich gibt es auf der Bridge nicht.");
      }
      config.data.areaId = body.id;
      engine.configChanged({ restart: true });
      return state();
    },

    // ---------------------------------------------- Szene nach dem Freigeben

    "POST /api/scenes/refresh": async () => {
      requireBridge();
      try {
        await loadScenes();
      } catch (err) {
        throw hueFailure(err);
      }
      return state();
    },

    // Szene wählen; ohne id wird keine ausgelöst.
    "POST /api/scene": async (body) => {
      requireBridge();
      if (body.id === null || body.id === undefined || body.id === "") {
        config.data.scene = null;
      } else {
        const scene = config.data.scenes.find((s) => s.id === body.id);
        if (!scene) throw new ApiError(400, "bad_scene", "Diese Szene gibt es auf der Bridge nicht. Lies die Szenen neu ein.");
        config.data.scene = { id: scene.id, name: scene.name, group: scene.group };
      }
      engine.sceneNote = null;
      engine.configChanged();
      return state();
    },

    // Die gewählte Szene sofort auslösen, zum Ausprobieren.
    "POST /api/scene/test": async () => {
      requireBridge();
      try {
        await engine.recallScene();
      } catch (err) {
        throw err.code ? hueFailure(err) : new ApiError(409, "scene", err.message);
      }
      return { ok: true };
    },

    // ------------------------------------------ Szene aus Home Assistant

    "POST /api/ha/scenes/refresh": async () => {
      if (!ha) throw new ApiError(409, "no_ha", "Home Assistant ist hier nicht erreichbar.");
      try {
        config.data.haScenes = await ha.getScenes();
      } catch (err) {
        throw new ApiError(502, err.code || "ha", err.message);
      }
      config.changed();
      return state();
    },

    "POST /api/ha/scene": async (body) => {
      if (!ha) throw new ApiError(409, "no_ha", "Home Assistant ist hier nicht erreichbar.");
      if (body.id === null || body.id === undefined || body.id === "") {
        config.data.haScene = null;
      } else {
        const scene = config.data.haScenes.find((s) => s.id === body.id);
        if (!scene) throw new ApiError(400, "bad_scene", "Diese Szene gibt es in Home Assistant nicht. Lies die Szenen neu ein.");
        config.data.haScene = { id: scene.id, name: scene.name, group: "" };
      }
      engine.haNote = null;
      engine.configChanged();
      return state();
    },

    "POST /api/ha/scene/test": async () => {
      try {
        await engine.recallHaScene();
      } catch (err) {
        throw new ApiError(err.code ? 502 : 409, err.code || "scene", err.message);
      }
      return { ok: true };
    },

    "POST /api/project/select": async (body) => projectChange(() => config.selectProject(String(body.id))),

    "POST /api/project/create": async (body) =>
      projectChange(() => config.createProject(body.name, Boolean(body.copy))),

    "POST /api/project/rename": async (body) => projectChange(() => config.renameProject(String(body.id), body.name)),

    "POST /api/project/delete": async (body) => projectChange(() => config.deleteProject(String(body.id))),

    "POST /api/patch": async (body) => {
      if (!fixturesIn("all").some((item) => item.key === body.key)) {
        throw new ApiError(400, "bad_key", "Diese Lampe oder Gruppe gibt es hier nicht.");
      }
      const entry = { dim: null, rgb: null, shutter: null, ...(config.data.patch[body.key] || {}) };
      if (body.dim !== undefined) entry.dim = readAddress(body.dim, 1, "Dimmer");
      if (body.rgb !== undefined) entry.rgb = readAddress(body.rgb, 3, "RGB");
      if (body.shutter !== undefined) entry.shutter = readAddress(body.shutter, 1, "Shutter");
      if (entry.dim || entry.rgb || entry.shutter) config.data.patch[body.key] = entry;
      else delete config.data.patch[body.key];
      engine.configChanged();
      return state();
    },

    "POST /api/patch/auto": async (body) => {
      const items = fixturesIn(body.scope);
      if (!Object.prototype.hasOwnProperty.call(AUTO_LAYOUTS, body.layout)) {
        throw new ApiError(400, "bad_layout", "Unbekannte Kanalbelegung.");
      }
      const layout = AUTO_LAYOUTS[body.layout];
      const footprint = layout.size;
      let addr = readAddress(body.start, footprint, "Startadresse");
      if (!addr) throw new ApiError(400, "bad_address", "Gib eine Startadresse an.");
      for (const item of items) {
        if (addr.u > MAX_UNIVERSE) break;
        config.data.patch[item.key] = layout.make(addr.u, addr.a);
        addr = nextAddress(addr, footprint, footprint);
      }
      engine.configChanged();
      return state();
    },

    "POST /api/patch/clear": async (body) => {
      for (const item of fixturesIn(body.scope)) delete config.data.patch[item.key];
      engine.configChanged();
      return state();
    },

    // ------------------------------------------------- Import aus grandMA3

    "POST /api/mvr/load": async (body) => {
      try {
        config.data.mvr = checkImport(body);
      } catch (err) {
        throw importFailure(err);
      }
      engine.configChanged();
      return state();
    },

    // Alle Fixtures des Imports zum Nachschlagen
    "GET /api/mvr/fixtures": async () => ({ fixtures: listFixtures(requireImport()) }),

    "POST /api/mvr/remove": async () => {
      config.data.mvr = null;
      engine.configChanged();
      return state();
    },

    // Fixture-ID einer Lampe setzen; leer nimmt sie wieder weg.
    "POST /api/mvr/id": async (body) => {
      if (!fixturesIn("all").some((item) => item.key === body.key)) {
        throw new ApiError(400, "bad_key", "Diese Lampe oder Gruppe gibt es hier nicht.");
      }
      let fid;
      try {
        fid = checkFid(body.fid);
      } catch (err) {
        throw importFailure(err);
      }
      if (fid) config.data.fids[body.key] = fid;
      else delete config.data.fids[body.key];
      engine.configChanged();
      return state();
    },

    // Fixture-IDs der Reihe nach vergeben (start) oder wegnehmen (ohne start).
    "POST /api/mvr/ids": async (body) => {
      const items = fixturesIn(body.scope);
      if (body.start === undefined || body.start === null) {
        for (const item of items) delete config.data.fids[item.key];
      } else {
        let ids;
        try {
          ids = sequence(body.start, items.length);
        } catch (err) {
          throw importFailure(err);
        }
        items.forEach((item, i) => (config.data.fids[item.key] = ids[i]));
      }
      engine.configChanged();
      return state();
    },

    // Kanalbelegung eines Fixture-Typs von Hand festlegen; leer nimmt sie wieder weg.
    "POST /api/mvr/type": async (body) => {
      const type = String(body.type || "");
      const mode = String(body.mode || "");
      if (!requireImport().fixtures.some((f) => f.type === type && f.mode === mode)) {
        throw new ApiError(400, "bad_type", "Diesen Fixture-Typ gibt es im Import nicht.");
      }
      let layout;
      try {
        layout = checkLayout(body);
      } catch (err) {
        throw importFailure(err);
      }
      if (layout) config.data.types[typeKey(type, mode)] = layout;
      else delete config.data.types[typeKey(type, mode)];
      // Der Patch folgt sofort: Sonst stünde die neue Belegung nur in der Liste
      // und bei den Lampen käme weiter die alte an.
      const applied = applyType(requireImport(), config.data.fids, fixturesIn("all"), config.data.patch, config.data.types, type, mode);
      engine.configChanged();
      return { ...state(), applied };
    },

    // Adressen aller zugeordneten Lampen in den Patch übertragen.
    "POST /api/mvr/apply": async (body) => {
      const changed = applyImport(requireImport(), config.data.fids, fixturesIn(body.scope), config.data.patch, config.data.types);
      engine.configChanged();
      return { ...state(), changed };
    },

    // -------------------------------------------------------- Bluetooth

    // Sucht einige Sekunden lang Lampen in der Nähe.
    "POST /api/ble/scan": async () => {
      if (!ble) throw new ApiError(409, "no_ble", "Bluetooth steht hier nicht zur Verfügung.");
      let found;
      try {
        found = await ble.scan(6000);
      } catch (err) {
        throw new ApiError(err.code === "busy" ? 409 : 502, err.code || "bluetooth", err.message);
      }
      const known = new Set(config.data.ble.map((b) => b.address));
      return { lamps: found.lamps.filter((l) => !known.has(l.address)), others: found.others };
    },

    "POST /api/ble/add": async (body) => {
      const address = cleanAddress(body.address);
      if (!address) {
        throw new ApiError(400, "bad_address", "Eine Bluetooth-Adresse sieht so aus: 99:88:77:66:55:EE.");
      }
      if (config.data.ble.some((b) => b.address === address)) {
        throw new ApiError(409, "known_device", "Diese Lampe ist schon eingerichtet.");
      }
      if (config.data.ble.length >= 8) {
        throw new ApiError(409, "too_many", "Mehr als 8 Bluetooth-Lampen gehen nicht. Ein Adapter hält nur wenige Verbindungen gleichzeitig.");
      }
      const name = String(body.name || "").replace(/\s+/g, " ").trim().slice(0, 40) || `Lampe ${address.slice(-5)}`;
      config.data.ble.push({ id: crypto.randomBytes(4).toString("hex"), address, name });
      engine.configChanged();
      return state();
    },

    "POST /api/ble/update": async (body) => {
      const device = config.data.ble.find((b) => b.id === body.id);
      if (!device) throw new ApiError(404, "no_device", "Diese Lampe gibt es nicht mehr.");
      const name = String(body.name || "").replace(/\s+/g, " ").trim();
      if (name === "" || name.length > 40) throw new ApiError(400, "bad_name", "Der Name braucht 1 bis 40 Zeichen.");
      device.name = name;
      engine.configChanged();
      return state();
    },

    "POST /api/ble/remove": async (body) => {
      const device = config.data.ble.find((b) => b.id === body.id);
      if (!device) throw new ApiError(404, "no_device", "Diese Lampe gibt es nicht mehr.");
      config.data.ble.splice(config.data.ble.indexOf(device), 1);
      engine.configChanged();
      return state();
    },

    // ------------------------------------------------------------- WLED

    "POST /api/wled/discover": async () => {
      const known = new Set(config.data.wled.map((w) => w.ip));
      return { devices: (await wledApi.discover()).filter((d) => !known.has(d.ip)) };
    },

    "POST /api/wled/add": async (body) => {
      const ip = String(body.ip || "").trim();
      if (!/^[A-Za-z0-9.-]{1,253}(:\d{1,5})?$/.test(ip)) {
        throw new ApiError(400, "bad_ip", "Gib die IP-Adresse des WLED-Geräts an, zum Beispiel 192.168.0.60.");
      }
      if (config.data.wled.some((w) => w.ip === ip)) {
        throw new ApiError(409, "known_device", "Dieses Gerät ist schon eingerichtet.");
      }
      if (config.data.wled.length >= 32) throw new ApiError(409, "too_many", "Mehr als 32 WLED-Geräte gehen nicht.");
      let info;
      try {
        info = await wledApi.probe(ip);
      } catch (err) {
        throw wledFailure(err);
      }
      const device = newDevice(info);
      // Die Presets gleich mitlesen; ohne sie geht es auch.
      device.presets = await wledApi.getPresets(ip).catch(() => []);
      config.data.wled.push(device);
      engine.wledOnline.set(device.id, true);
      engine.configChanged();
      return state();
    },

    "POST /api/wled/update": async (body) => {
      const device = findWled(String(body.id));
      try {
        // Für die Aufteilung nach Segmenten den aktuellen Stand vom Gerät holen.
        if (body.grouping && body.grouping.mode === "segments") {
          const info = await wledApi.probe(device.ip);
          Object.assign(device, { name: info.name, count: info.count, udpPort: info.udpPort, version: info.version, segments: info.segments });
          engine.wledOnline.set(device.id, true);
        }
        device.grouping = checkGrouping(device, body.grouping);
      } catch (err) {
        throw wledFailure(err);
      }
      engine.configChanged();
      return state();
    },

    // Preset wählen, das nach dem Freigeben abgerufen wird; ohne preset keines.
    "POST /api/wled/preset": async (body) => {
      const device = findWled(String(body.id));
      if (body.preset === null || body.preset === undefined || body.preset === "") {
        device.preset = null;
      } else {
        const preset = (device.presets || []).find((p) => p.id === Number(body.preset));
        if (!preset) throw new ApiError(400, "bad_preset", "Dieses Preset gibt es auf dem Gerät nicht. Lies die Presets neu ein.");
        device.preset = { id: preset.id, name: preset.name };
      }
      engine.presetNote = null;
      engine.configChanged();
      return state();
    },

    "POST /api/wled/presets": async (body) => {
      const device = findWled(String(body.id));
      try {
        await engine.refreshPresets(device);
      } catch (err) {
        throw wledFailure(err);
      }
      return state();
    },

    // Das gewählte Preset sofort abrufen, zum Ausprobieren.
    "POST /api/wled/preset/test": async (body) => {
      const device = findWled(String(body.id));
      if (!device.preset) throw new ApiError(409, "no_preset", "Wähl zuerst ein Preset.");
      try {
        await wledApi.applyPreset(device.ip, device.preset.id);
      } catch (err) {
        throw wledFailure(err);
      }
      return { ok: true };
    },

    "POST /api/wled/remove": async (body) => {
      const device = findWled(String(body.id));
      config.data.wled.splice(config.data.wled.indexOf(device), 1);
      engine.wledOnline.delete(device.id);
      engine.configChanged();
      return state();
    },

    "POST /api/settings": async (body) => {
      const s = config.data.settings;
      if (body.enabled !== undefined) s.enabled = Boolean(body.enabled);
      if (body.mode !== undefined) {
        if (body.mode !== "auto" && body.mode !== "always") {
          throw new ApiError(400, "bad_mode", "Unbekannte Betriebsart.");
        }
        s.mode = body.mode;
      }
      if (body.releaseSeconds !== undefined) {
        const n = Number(body.releaseSeconds);
        if (!Number.isFinite(n) || n < 0 || n > 3600) {
          throw new ApiError(400, "bad_seconds", "Die Wartezeit muss zwischen 0 und 3600 Sekunden liegen.");
        }
        s.releaseSeconds = Math.round(n);
      }
      if (body.strobe !== undefined) {
        const b = body.strobe || {};
        const from = Number(b.from), to = Number(b.to);
        const minHz = Number(b.minHz), maxHz = Number(b.maxHz);
        if (![from, to].every((n) => Number.isInteger(n) && n >= 0 && n <= 255) || from > to) {
          throw new ApiError(400, "bad_strobe", "Der DMX-Bereich braucht zwei ganze Werte von 0 bis 255, den kleineren zuerst.");
        }
        if (![minHz, maxHz].every((n) => Number.isFinite(n) && n >= 0.2 && n <= 12.5) || minHz > maxHz) {
          throw new ApiError(400, "bad_strobe", "Die Blitzfrequenz muss zwischen 0,2 und 12,5 Hz liegen, die langsamere zuerst.");
        }
        s.strobe = { from, to, minHz, maxHz };
      }
      engine.configChanged();
      return state();
    },

    "POST /api/identify": async (body) => {
      try {
        await engine.identify(String(body.key || ""));
      } catch (err) {
        throw err.code ? hueFailure(err) : new ApiError(409, "identify", err.message);
      }
      return { ok: true };
    },
  };

  function readBody(req, limit) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on("data", (c) => {
        size += c.length;
        if (size > limit) {
          reject(new ApiError(413, "too_large", "Anfrage zu groß."));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on("end", () => {
        if (size === 0) return resolve({});
        try {
          const json = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          resolve(json && typeof json === "object" ? json : {});
        } catch (_) {
          reject(new ApiError(400, "bad_json", "Anfrage nicht lesbar."));
        }
      });
      req.on("error", reject);
    });
  }

  function sendJson(res, status, data) {
    const body = Buffer.from(JSON.stringify(data));
    res.writeHead(status, {
      "Content-Type": MIME[".json"],
      "Content-Length": body.length,
      "Cache-Control": "no-store",
    });
    res.end(body);
  }

  function serveFile(req, res, urlPath) {
    const rel = urlPath === "/" ? "index.html" : decodeURIComponent(urlPath).replace(/^\/+/, "");
    const file = path.resolve(publicDir, rel);
    if (file !== publicDir && !file.startsWith(publicDir + path.sep)) {
      res.writeHead(403).end();
      return;
    }
    fs.readFile(file, (err, data) => {
      if (err) {
        res.writeHead(404, { "Content-Type": MIME[".txt"] }).end("Nicht gefunden");
        return;
      }
      const type = MIME[path.extname(file)] || "application/octet-stream";
      const cache = file.endsWith(".woff2") ? "public, max-age=31536000, immutable" : "no-cache";
      res.writeHead(200, { "Content-Type": type, "Content-Length": data.length, "Cache-Control": cache });
      res.end(req.method === "HEAD" ? undefined : data);
    });
  }

  function openEvents(req, res) {
    if (clients.size >= 30) {
      res.writeHead(503).end();
      return;
    }
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write("retry: 2000\n\n");
    clients.add(res);
    req.on("close", () => clients.delete(res));
  }

  // Fünfmal pro Sekunde den Live-Stand an alle offenen Seiten schicken.
  const push = setInterval(() => {
    if (clients.size === 0) return;
    const data = `data: ${JSON.stringify({ rev: config.rev, status: engine.status(), live: engine.live })}\n\n`;
    for (const res of clients) res.write(data);
  }, 200);
  push.unref();

  async function handle(req, res) {
    if (allowFrom.length) {
      const from = String(req.socket.remoteAddress || "").replace(/^::ffff:/, "");
      if (!allowFrom.includes(from)) {
        const now = Date.now();
        if (now - (refused.get(from) || 0) > 60000) {
          if (refused.size > 100) refused.clear();
          refused.set(from, now);
          console.log(`Anfrage von ${from} abgelehnt. Erlaubt ist nur ${allowFrom.join(", ")}.`);
        }
        res.writeHead(403, { "Content-Type": MIME[".txt"] });
        res.end(`Diese Oberfläche ist nur über Home Assistant erreichbar.\nAbsender dieser Anfrage: ${from}\n`);
        return;
      }
    }

    const url = new URL(req.url, "http://localhost");
    const route = routes[`${req.method} ${url.pathname}`];

    if (req.method === "GET" && url.pathname === "/api/events") return openEvents(req, res);

    if (route) {
      try {
        let body = {};
        if (req.method === "POST") {
          // Nur JSON annehmen. Das hält fremde Webseiten davon ab, über den
          // Browser eines Nutzers hier etwas zu verstellen.
          if (!/^application\/json\b/i.test(req.headers["content-type"] || "")) {
            throw new ApiError(415, "bad_type", "Erwartet wird JSON.");
          }
          // Ein importierter Patch darf größer sein als die übrigen Anfragen.
          body = await readBody(req, url.pathname === "/api/mvr/load" ? 4 * 1024 * 1024 : 65536);
        }
        sendJson(res, 200, await route(body));
      } catch (err) {
        if (err instanceof ApiError) return sendJson(res, err.status, { error: err.code, message: err.message });
        console.error("Fehler bei", req.method, url.pathname, err);
        sendJson(res, 500, { error: "internal", message: "Interner Fehler. Details stehen im Protokoll des Dienstes." });
      }
      return;
    }

    if (url.pathname.startsWith("/api/")) {
      return sendJson(res, 404, { error: "not_found", message: "Unbekannte Adresse." });
    }
    if (req.method === "GET" || req.method === "HEAD") return serveFile(req, res, url.pathname);
    res.writeHead(405).end();
  }

  const server = http.createServer((req, res) => {
    // Eine verunglückte Anfrage darf den Dienst nicht beenden.
    handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(400);
      res.end();
    });
  });

  server.on("close", () => clearInterval(push));
  return server;
}

module.exports = { createServer };
