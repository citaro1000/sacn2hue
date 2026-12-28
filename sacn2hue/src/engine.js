"use strict";
// Rechnet DMX-Werte nach Patch in Farben um und gibt sie aus: an Hue-Lampen
// über den Stream der Bridge, an WLED-Strips gruppenweise per UDP.

const { DEFAULTS } = require("./config");
const { splitGroups, REALTIME_TIMEOUT_S } = require("./wled");

const IDENTIFY_MS = 1800;
const IDENTIFY_BLINK_MS = 300;
// Anteil einer Blitzperiode, in dem die Lampe leuchtet.
const STROBE_DUTY = 0.5;
const DARK = Object.freeze({ dim: 0, r: 0, g: 0, b: 0 });
// Pause zwischen dem Ende des Streams und dem Auslösen der Szene, damit die
// Bridge die Lampen erst vollständig freigibt.
const SCENE_DELAY_MS = 1000;
// So lange nach dem letzten Paket wartet ein Preset: bis WLED den Strip sicher
// wieder selbst führt.
const PRESET_DELAY_MS = REALTIME_TIMEOUT_S * 1000 + 500;

/**
 * Rechnet 8-Bit-Dimmer und 8-Bit-RGB in die 16-Bit-Werte der Bridge um.
 * Dimmer und Farbe werden multipliziert; 255 × 255 ergibt genau 65535.
 */
function mix(dim, r, g, b) {
  const k = (dim * 65535) / 65025;
  return { r: Math.round(r * k), g: Math.round(g * k), b: Math.round(b * k) };
}

/**
 * Blitzfrequenz in Hertz für einen Wert des Shutter-Kanals. Außerhalb des
 * eingestellten DMX-Bereichs 0, das heißt: Lampe offen, kein Strobe.
 * Innerhalb steigt die Frequenz gleichmäßig von minHz auf maxHz.
 */
function strobeHz(value, s) {
  if (value < s.from || value > s.to) return 0;
  if (s.to === s.from) return s.maxHz;
  return s.minHz + ((value - s.from) / (s.to - s.from)) * (s.maxHz - s.minHz);
}

/** Hat die Lampe mindestens eine Adresse? */
function hasPatch(p) {
  return Boolean(p && (p.dim || p.rgb || p.shutter));
}

class Engine {
  /**
   * @param {object} [parts.wled] Ausgabe an WLED-Geräte (send(device, pixels))
   * @param {object} [parts.wledApi] Zugriff auf WLED-Geräte (probe(ip))
   * @param {object} [parts.ble] Ausgabe an Bluetooth-Lampen (siehe ble.js)
   * @param {object} [parts.ha] Zugang zu Home Assistant (siehe ha.js)
   */
  constructor({ config, sacn, stream, api, wled = null, wledApi = null, ble = null, ha = null }) {
    this.config = config;
    this.sacn = sacn;
    this.stream = stream;
    this.api = api;
    this.wled = wled;
    this.ble = ble;
    this.ha = ha;
    this.wledApi = wledApi;
    // Gerät -> erreichbar? Fehlt der Eintrag, wurde noch nicht nachgesehen.
    this.wledOnline = new Map();
    this.wledSending = false;
    this._wledCache = new Map();
    this._polling = false;
    this.live = {};
    this.lastSignal = -Infinity;
    this.identifying = new Map();
    // Fortschritt der Blitzperiode (0 bis 1) je Shutter-Adresse
    this.phases = new Map();
    this._lastTick = 0;
    this._timer = null;
    this._fps = 0;
    // Hat der laufende Stream die Lampen tatsächlich übernommen?
    this._streamed = false;
    // Zähler der Freigaben; eine neuere macht das Auslösen einer älteren hinfällig.
    this._release = 0;
    this.sceneDelayMs = SCENE_DELAY_MS;
    this.presetDelayMs = PRESET_DELAY_MS;
    // Ergebnis des letzten Auslösens nach einer Freigabe: { ok, text } oder null
    this.sceneNote = null;

    // Läuft gerade eine Ausgabe? Und was hat in dieser Phase Daten bekommen?
    // Danach richtet sich, was nach dem Freigeben abgerufen wird.
    this._active = false;
    this._used = { hue: false, ble: false, wled: new Set() };
    // Gehen gerade Farben an Bluetooth-Lampen?
    this._bleSending = false;
    // Zähler für Presets und die Szene aus Home Assistant: Eine neue Ausgabe
    // macht beides hinfällig, solange es noch aussteht.
    this._haRelease = 0;
    // Das Abmelden des Hue-Streams, auf das die Szene aus Home Assistant wartet
    this._stopping = null;
    // Ergebnisse nach der letzten Freigabe: WLED-Presets und Szene aus Home Assistant
    this.presetNote = null;
    this.haNote = null;
  }

  start() {
    this.syncUniverses();
    this._schedule();
  }

  _schedule() {
    const fps = Math.min(60, Math.max(10, Number(this.config.data.settings.fps) || 50));
    if (fps === this._fps && this._timer) return;
    clearInterval(this._timer);
    this._fps = fps;
    this._timer = setInterval(() => this.tick(), Math.round(1000 / fps));
  }

  get area() {
    const d = this.config.data;
    return d.areas.find((a) => a.id === d.areaId) || null;
  }

  isPatched(key) {
    return hasPatch(this.config.data.patch[key]);
  }

  /** Anzahl gepatchter Hue-Lampen im gewählten Bereich. */
  patchedCount() {
    const area = this.area;
    return area ? area.channels.filter((ch) => this.isPatched(ch.key)).length : 0;
  }

  // ------------------------------------------------------------ Bluetooth

  get bleDevices() {
    return this.config.data.ble || [];
  }

  blePatchedCount() {
    return this.bleDevices.filter((device) => this.isPatched(`ble:${device.id}`)).length;
  }

  // ---------------------------------------------------------------- WLED

  get devices() {
    return this.config.data.wled || [];
  }

  /** Gruppen eines Geräts samt Puffer für die Farbwerte. Neu berechnet nur bei Änderungen. */
  _wledEntry(device) {
    const signature = JSON.stringify([device.name, device.count, device.grouping, device.segments]);
    let entry = this._wledCache.get(device.id);
    if (!entry || entry.signature !== signature) {
      entry = { signature, groups: splitGroups(device), pixels: new Uint8Array(device.count * 3) };
      this._wledCache.set(device.id, entry);
    }
    return entry;
  }

  wledGroups(device) {
    return this._wledEntry(device).groups;
  }

  wledPatchedCount() {
    let n = 0;
    for (const device of this.devices) n += this.wledGroups(device).filter((g) => this.isPatched(g.key)).length;
    return n;
  }

  /**
   * Alles, was sich patchen lässt, in der Reihenfolge der Oberfläche: die
   * Hue-Lampen des gewählten Bereichs, dann je WLED-Gerät seine Gruppen.
   * @returns {{id:string, kind:string, title:string, items:{key:string,name:string}[]}[]}
   */
  fixtureGroups() {
    const out = [];
    const area = this.area;
    if (area) {
      out.push({
        id: "hue",
        kind: "hue",
        title: `Hue: ${area.name}`,
        items: area.channels.map((ch) => ({ key: ch.key, name: ch.name })),
      });
    }
    for (const device of this.devices) {
      out.push({
        id: `wled:${device.id}`,
        kind: "wled",
        title: `WLED: ${device.name}`,
        items: this.wledGroups(device).map((g) => ({ key: g.key, name: g.name, leds: g.stop - g.start })),
      });
    }
    if (this.bleDevices.length) {
      out.push({
        id: "ble",
        kind: "ble",
        title: "Bluetooth",
        items: this.bleDevices.map((device) => ({ key: `ble:${device.id}`, name: device.name })),
      });
    }
    return out;
  }

  /**
   * Fragt die WLED-Geräte ab: erreichbar? Haben sich Name, LED-Anzahl oder
   * Segmente geändert, zieht der Patch nach.
   */
  async pollWled() {
    if (!this.wledApi || this._polling) return;
    this._polling = true;
    try {
      await Promise.all(
        this.devices.map(async (device) => {
          try {
            const info = await this.wledApi.probe(device.ip);
            this.wledOnline.set(device.id, true);
            const changed =
              info.count !== device.count ||
              info.name !== device.name ||
              info.udpPort !== device.udpPort ||
              JSON.stringify(info.segments) !== JSON.stringify(device.segments);
            if (!changed) return;
            Object.assign(device, { name: info.name, count: info.count, udpPort: info.udpPort, version: info.version, segments: info.segments });
            if (device.grouping.mode === "segments" && !info.segments.length) device.grouping.mode = "all";
            this.configChanged();
          } catch (_) {
            this.wledOnline.set(device.id, false);
          }
        })
      );
    } finally {
      this._polling = false;
    }
  }

  // ------------------------------------------------------------- Abläufe

  /** Teilt dem Empfänger mit, welche Universen der aktuelle Patch braucht. */
  syncUniverses() {
    const universes = new Set();
    for (const group of this.fixtureGroups()) {
      for (const item of group.items) {
        const p = this.config.data.patch[item.key];
        if (!p) continue;
        if (p.dim) universes.add(p.dim.u);
        if (p.rgb) universes.add(p.rgb.u);
        if (p.shutter) universes.add(p.shutter.u);
      }
    }
    this.sacn.setUniverses(universes);
  }

  /** Nach Änderungen an Patch oder Einstellungen aufrufen. */
  configChanged({ restart = false } = {}) {
    this.config.changed();
    this.syncUniverses();
    this._schedule();
    if (restart) this.restartStream();
  }

  /**
   * Übernimmt eine frisch von der Bridge gelesene Liste der Bereiche. Ist der
   * gewählte Bereich verschwunden, rückt der erste nach.
   */
  setAreas(areas) {
    const d = this.config.data;
    const before = JSON.stringify(this.area);
    d.areas = areas;
    if (!areas.some((a) => a.id === d.areaId)) d.areaId = areas.length ? areas[0].id : null;
    this.configChanged({ restart: JSON.stringify(this.area) !== before });
  }

  /** Baut den Stream neu auf, etwa nach einem Wechsel des Bereichs. */
  restartStream() {
    if (this.stream.wanted) this.stream.stop();
  }

  tick() {
    const now = Date.now();
    const { patch } = this.config.data;
    const area = this.area;
    const cache = new Map();
    let signal = false;

    const dmx = (u) => {
      if (!cache.has(u)) {
        const d = this.sacn.getDmx(u, now);
        if (d && d.active) signal = true;
        cache.set(u, d);
      }
      return cache.get(u);
    };

    // Shutter: je Adresse einmal pro Durchlauf auswerten. Lampen am selben
    // Kanal teilen sich die Phase und blitzen deshalb gemeinsam.
    const strobe = this.config.data.settings.strobe || DEFAULTS.settings.strobe;
    const dt = Math.min(0.1, Math.max(0, (now - this._lastTick) / 1000));
    this._lastTick = now;
    const shutters = new Map();
    const shutter = (addr) => {
      const id = `${addr.u}.${addr.a}`;
      let s = shutters.get(id);
      if (!s) {
        const d = dmx(addr.u);
        const hz = strobeHz(d ? d.data[addr.a - 1] : 0, strobe);
        let open = true;
        if (hz > 0) {
          // Ein neuer Strobe beginnt mit einem Blitz, danach läuft die Phase weiter.
          const phase = this.phases.has(id) ? (this.phases.get(id) + hz * dt) % 1 : 0;
          this.phases.set(id, phase);
          open = phase < STROBE_DUTY;
        }
        s = { hz, open };
        shutters.set(id, s);
      }
      return s;
    };

    const live = {};
    /**
     * Was ein Gerät (Hue-Lampe oder WLED-Gruppe) jetzt ausgeben soll.
     * @returns {{dim:number,r:number,g:number,b:number,identify?:boolean}|null} null: nicht ansteuern
     */
    const evaluate = (key) => {
      const p = patch[key];
      const patched = hasPatch(p);
      const until = this.identifying.get(key);
      if (until !== undefined && now >= until) this.identifying.delete(key);
      const identify = until !== undefined && now < until;
      if (!patched && !identify) return null;

      // Ohne Dimmer läuft das Gerät voll, ohne RGB leuchtet es weiß,
      // ohne Shutter bleibt es offen.
      let dim = 255, r = 255, g = 255, b = 255;
      let hz = 0, open = true;
      if (patched) {
        if (p.dim) {
          const d = dmx(p.dim.u);
          dim = d ? d.data[p.dim.a - 1] : 0;
        }
        if (p.rgb) {
          const d = dmx(p.rgb.u);
          const i = p.rgb.a - 1;
          if (d) {
            r = d.data[i];
            g = d.data[i + 1];
            b = d.data[i + 2];
          } else {
            r = g = b = 0;
          }
        }
        if (p.shutter) ({ hz, open } = shutter(p.shutter));
        live[key] = [dim, r, g, b, Math.round(hz * 10) / 10];
      }

      if (identify) {
        const on = Math.floor((until - now) / IDENTIFY_BLINK_MS) % 2 === 1;
        return on ? { dim: 255, r: 255, g: 255, b: 255, identify: true } : { dim: 0, r: 0, g: 0, b: 0, identify: true };
      }
      if (!open) return DARK;
      return { dim, r, g, b };
    };

    // Hue: ein Farbwert je Lampe des gewählten Bereichs
    const frame = [];
    if (area) {
      for (const ch of area.channels) {
        const v = evaluate(ch.key);
        if (!v) continue;
        const out = mix(v.dim, v.r, v.g, v.b);
        frame.push({ id: ch.id, r: out.r, g: out.g, b: out.b });
      }
    }

    // WLED: jede Gruppe füllt ihren Abschnitt des Strips mit ihrer Farbe.
    // Gruppen ohne Adresse bleiben dunkel.
    const strips = [];
    for (const device of this.devices) {
      const { groups, pixels } = this._wledEntry(device);
      let used = false, force = false;
      pixels.fill(0);
      for (const group of groups) {
        const v = evaluate(group.key);
        if (!v) continue;
        used = true;
        if (v.identify) force = true;
        const r = Math.round((v.r * v.dim) / 255);
        const g = Math.round((v.g * v.dim) / 255);
        const b = Math.round((v.b * v.dim) / 255);
        if (r === 0 && g === 0 && b === 0) continue;
        for (let i = group.start * 3; i < group.stop * 3; i += 3) {
          pixels[i] = r;
          pixels[i + 1] = g;
          pixels[i + 2] = b;
        }
      }
      if (used) strips.push({ device, pixels, force });
    }

    // Bluetooth-Lampen: eine Farbe je Lampe. Verbunden wird nur, was gepatcht
    // ist und gerade Farben bekommen soll.
    const bleColours = [];
    if (this.ble) {
      for (const device of this.bleDevices) {
        const v = evaluate(`ble:${device.id}`);
        if (!v) continue;
        bleColours.push([device, Math.round((v.r * v.dim) / 255), Math.round((v.g * v.dim) / 255), Math.round((v.b * v.dim) / 255)]);
      }
    }

    // Phasen von Kanälen vergessen, die nicht mehr blitzen. Der nächste Strobe
    // dort beginnt dann wieder mit einem Blitz.
    for (const id of this.phases.keys()) {
      const s = shutters.get(id);
      if (!s || s.hz === 0) this.phases.delete(id);
    }

    if (signal) this.lastSignal = now;
    this.live = live;

    if (this.stream.state === "streaming") this._streamed = true;
    const want = this.wantStream(now);
    if (want && !this.stream.wanted) {
      this._streamed = false;
      this._release += 1; // eine noch ausstehende Szene entfällt
      this.sceneNote = null;
      this.stream.start(this.config.data.bridge, area.id);
    } else if (!want && this.stream.wanted) {
      const scene = this._streamed && this.releaseScene();
      this._streamed = false;
      const stopping = this.stream.stop();
      this._stopping = stopping;
      if (scene) this._recallAfter(stopping, scene);
    }

    if (frame.length) this.stream.send(frame);

    // WLED braucht keinen Verbindungsaufbau: Solange Pakete kommen, zeigt der
    // Strip sie an. Bleiben sie aus, übernimmt WLED nach zwei Sekunden wieder selbst.
    const sendWled = this.wantWled(now);
    this.wledSending = false;
    if (this.wled) {
      for (const strip of strips) {
        if (!sendWled && !strip.force) continue;
        this.wled.send(strip.device, strip.pixels);
        if (sendWled) {
          this.wledSending = true;
          this._used.wled.add(strip.device.id);
        }
      }
    }

    if (this.ble) {
      const wanted = new Set(sendWled ? bleColours.map(([device]) => device.id) : []);
      this.ble.update(this.bleDevices, wanted, now);
      if (sendWled) for (const [device, r, g, b] of bleColours) this.ble.send(device, r, g, b);
      this._bleSending = wanted.size > 0;
      if (wanted.size) this._used.ble = true;
    }

    // Übergang von „Ausgabe läuft“ zu „freigegeben“: weil das Signal ausbleibt
    // oder die Ausgabe ausgeschaltet wurde.
    if (sendWled) {
      if (!this._active) {
        this._active = true;
        this._haRelease += 1; // was nach der letzten Freigabe noch aussteht, entfällt
        this.presetNote = null;
        this.haNote = null;
      }
      if (this.stream.state === "streaming") this._used.hue = true;
    } else if (this._active) {
      this._active = false;
      this._afterRelease();
    }
  }

  /** Nach dem Freigeben: Presets der WLED-Geräte abrufen, Szene aus Home Assistant auslösen. */
  _afterRelease() {
    const d = this.config.data;
    const used = this._used;
    this._used = { hue: false, ble: false, wled: new Set() };
    const run = ++this._haRelease;
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    // Läuft inzwischen wieder eine Ausgabe, gehören die Geräte dem Pult.
    const stillFree = () => run === this._haRelease && !this._active;

    // WLED hält die letzten Daten vom Pult noch zwei Sekunden und führt den
    // Strip erst danach wieder selbst. Vorher käme ein Preset zwar an, träfe
    // aber auf einen Strip, der noch dem Pult gehört. Darum wird gewartet.
    const strips = this.wledApi ? this.devices.filter((device) => device.preset && used.wled.has(device.id)) : [];
    const wledFree = used.wled.size ? wait(this.presetDelayMs) : Promise.resolve();
    const presets = wledFree.then(async () => {
      if (!strips.length || !stillFree()) return;
      const errors = await Promise.all(
        strips.map((device) =>
          this.wledApi.applyPreset(device.ip, device.preset.id).then(
            () => null,
            (err) => `Preset „${device.preset.name}“ auf ${device.name} ließ sich nicht abrufen: ${err.message}`
          )
        )
      );
      const failed = errors.filter(Boolean);
      this.presetNote = failed.length
        ? { ok: false, text: failed[0] }
        : { ok: true, text: strips.length === 1 ? `Preset „${strips[0].preset.name}“ abgerufen` : `Presets auf ${strips.length} Strips abgerufen` };
      console.log(`WLED: ${this.presetNote.text}`);
    });

    // Home Assistant: wenn überhaupt etwas ausgegeben wurde. Erst ist der
    // Hue-Stream abgemeldet und jeder Strip wieder bei WLED, dann folgt eine
    // kurze Pause: So sind die Geräte frei, bevor Home Assistant sie schaltet.
    const scene = d.haScene;
    if (scene && this.ha && (used.hue || used.ble || used.wled.size)) {
      Promise.all([Promise.resolve(used.hue ? this._stopping : null).catch(() => {}), presets.catch(() => {})])
        .then(() => wait(this.sceneDelayMs))
        .then(async () => {
          if (!stillFree()) return;
          try {
            await this.ha.recallScene(scene.id);
            this.haNote = { ok: true, text: `Szene „${scene.name}“ ausgelöst` };
          } catch (err) {
            this.haNote = { ok: false, text: `Szene „${scene.name}“ ließ sich nicht auslösen: ${err.message}` };
          }
          console.log(`Home Assistant: ${this.haNote.text}`);
        });
    }
    presets.catch(() => {});
  }

  /** Bekommt gerade irgendein Gerät Daten vom Pult? */
  outputting() {
    return Boolean(this.stream.wanted || this.wledSending || this._bleSending);
  }

  /** Löst die gewählte Szene aus Home Assistant sofort aus, zum Ausprobieren. */
  async recallHaScene() {
    const d = this.config.data;
    if (!this.ha) throw new Error("Home Assistant ist hier nicht erreichbar.");
    if (!d.haScene) throw new Error("Wähl zuerst eine Szene.");
    if (this.outputting()) {
      throw new Error("Solange das Pult die Geräte steuert, hätte die Szene keine Wirkung. Schalt die Ausgabe aus oder nimm das sACN weg.");
    }
    await this.ha.recallScene(d.haScene.id);
  }

  /** Liest die Presets eines WLED-Geräts neu. */
  async refreshPresets(device) {
    device.presets = await this.wledApi.getPresets(device.ip);
    // Wurde das gewählte Preset am Gerät umbenannt, gilt der neue Name.
    const current = device.preset && device.presets.find((p) => p.id === device.preset.id);
    if (current) device.preset = { id: current.id, name: current.name };
    this.configChanged();
  }

  /**
   * Liegt sACN an? lastSignal wird gesetzt, solange ein gepatchtes Universum
   * eine Quelle hat. Eine Quelle gilt nach 2,5 Sekunden ohne Paket als weg,
   * danach läuft die eingestellte Wartezeit.
   */
  hasSignal(now = Date.now()) {
    const hold = Math.max(0, Number(this.config.data.settings.releaseSeconds) || 0) * 1000;
    return now - this.lastSignal <= hold;
  }

  wantStream(now = Date.now()) {
    const d = this.config.data;
    if (!d.settings.enabled || !d.bridge || !this.area) return false;
    if (this.patchedCount() === 0) return false;
    return d.settings.mode === "always" || this.hasSignal(now);
  }

  /**
   * Die Szene, die jetzt nach dem Freigeben dran wäre, oder null. Ausgelöst
   * wird nur, wenn sacn2hue die Lampen absichtlich freigibt: weil das Signal
   * ausbleibt oder die Ausgabe ausgeschaltet wurde. Nicht, wenn Bridge, Bereich
   * oder Patch fehlen, und nicht bei einem Neuaufbau des Streams.
   */
  releaseScene() {
    const d = this.config.data;
    if (!d.scene || !d.bridge || !this.area) return null;
    if (d.settings.enabled && this.patchedCount() === 0) return null;
    return d.scene;
  }

  /** Löst die Szene aus, sobald der Stream abgemeldet ist. */
  _recallAfter(stopping, scene) {
    const run = ++this._release;
    const bridge = this.config.data.bridge;
    Promise.resolve(stopping)
      .then(() => new Promise((resolve) => setTimeout(resolve, this.sceneDelayMs)))
      .then(async () => {
        // Läuft inzwischen wieder ein Stream, gehören die Lampen dem Pult.
        if (run !== this._release || this.stream.wanted) return;
        try {
          await this.api.recallScene(bridge, scene.id);
          this.sceneNote = { ok: true, text: `Szene „${scene.name}“ ausgelöst` };
          console.log(`Lampen freigegeben, Szene „${scene.name}“ ausgelöst.`);
        } catch (err) {
          this.sceneNote = { ok: false, text: `Szene „${scene.name}“ ließ sich nicht auslösen: ${err.message}` };
          console.log(this.sceneNote.text);
        }
      })
      .catch(() => {});
  }

  /** Löst die gewählte Szene sofort aus, zum Ausprobieren. */
  async recallScene() {
    const d = this.config.data;
    if (!d.bridge) throw new Error("Es ist keine Bridge gekoppelt.");
    if (!d.scene) throw new Error("Wähl zuerst eine Szene.");
    if (this.stream.wanted) {
      throw new Error("Solange der Stream läuft, steuert das Pult die Lampen. Schalt die Ausgabe aus oder nimm das sACN weg.");
    }
    await this.api.recallScene(d.bridge, d.scene.id);
  }

  /** Sollen WLED-Strips und Bluetooth-Lampen gerade Daten bekommen? */
  wantWled(now = Date.now()) {
    const s = this.config.data.settings;
    return Boolean(s.enabled) && (s.mode === "always" || this.hasSignal(now));
  }

  /** Lässt eine Lampe oder Gruppe blinken, damit man sie im Raum findet. */
  async identify(key) {
    const bleDevice = this.bleDevices.find((device) => `ble:${device.id}` === key);
    if (bleDevice) {
      if (!this.ble) throw new Error("Bluetooth steht hier nicht zur Verfügung.");
      // Die Lampe wird dafür verbunden, falls sie es nicht ist.
      this.ble.identify(bleDevice);
      return;
    }
    if (this.devices.some((device) => this.wledGroups(device).some((g) => g.key === key))) {
      // Für die Dauer des Blinkens gehen Daten an den Strip, auch ohne sACN.
      this.identifying.set(key, Date.now() + IDENTIFY_MS);
      return;
    }
    const area = this.area;
    const ch = area && area.channels.find((c) => c.key === key);
    if (!ch) throw new Error("Diese Lampe gehört nicht zum gewählten Bereich.");
    if (this.stream.connected) {
      this.identifying.set(key, Date.now() + IDENTIFY_MS);
    } else if (ch.deviceId && this.config.data.bridge) {
      await this.api.identify(this.config.data.bridge, ch.deviceId);
    } else {
      throw new Error("Blinken geht erst, wenn eine Bridge gekoppelt ist.");
    }
  }

  /** Zustand für die Oberfläche, in Worten, die dort direkt angezeigt werden. */
  status(now = Date.now()) {
    const d = this.config.data;
    const patched = this.patchedCount();
    let hue;
    if (!d.bridge) hue = { state: "off", text: "Keine Bridge gekoppelt" };
    else if (!this.area) hue = { state: "off", text: "Kein Entertainment-Bereich gewählt" };
    else if (!d.settings.enabled) hue = { state: "off", text: "Ausgabe ist aus" };
    else if (patched === 0) hue = { state: "off", text: "Noch keine Lampe gepatcht" };
    else if (this.stream.state === "streaming") {
      hue = { state: "ok", text: `Stream läuft, ${patched} ${patched === 1 ? "Lampe" : "Lampen"}` };
    } else if (this.stream.state === "starting") hue = { state: "busy", text: "Stream wird aufgebaut" };
    else if (this.stream.state === "error") hue = { state: "error", text: this.stream.message };
    else hue = { state: "idle", text: "Wartet auf sACN, Lampen sind frei" };
    // Nach einer Freigabe: Was aus der Szene wurde, steht dabei.
    if (this.sceneNote && d.bridge && (hue.state === "idle" || hue.text === "Ausgabe ist aus")) {
      hue = this.sceneNote.ok
        ? { state: hue.state, text: `${hue.text.split(",")[0]}, ${this.sceneNote.text}` }
        : { state: "error", text: this.sceneNote.text };
    }

    // WLED erscheint nur, wenn Geräte eingerichtet sind.
    let wled = null;
    const devices = this.devices;
    if (devices.length) {
      const groups = this.wledPatchedCount();
      const offline = devices.filter((device) => this.wledOnline.get(device.id) === false);
      const count = `${groups} ${groups === 1 ? "Gruppe" : "Gruppen"}`;
      if (!d.settings.enabled) wled = { state: "off", text: "Ausgabe ist aus" };
      else if (groups === 0) wled = { state: "off", text: "Noch keine Gruppe gepatcht" };
      else if (offline.length === devices.length) {
        wled = { state: "error", text: devices.length === 1 ? `${devices[0].name} ist nicht erreichbar` : "Kein Gerät erreichbar" };
      } else {
        wled = this.wantWled(now)
          ? { state: "ok", text: `Sendet, ${count}` }
          : { state: "idle", text: "Wartet auf sACN, Strips sind frei" };
        if (offline.length) {
          wled = { state: "busy", text: `${wled.text}. Nicht erreichbar: ${offline.map((x) => x.name).join(", ")}` };
        }
      }
      // Nach einer Freigabe: Was aus den Presets wurde, steht dabei.
      if (this.presetNote && (wled.state === "idle" || wled.text === "Ausgabe ist aus")) {
        wled = this.presetNote.ok
          ? { state: wled.state, text: `${wled.text.split(",")[0]}, ${this.presetNote.text}` }
          : { state: "error", text: this.presetNote.text };
      }
    }
    // Bluetooth erscheint nur, wenn Lampen eingerichtet sind.
    let ble = null;
    const bleStates = {};
    if (this.ble && this.bleDevices.length) {
      const lamps = this.blePatchedCount();
      const count = (n) => `${n} ${n === 1 ? "Lampe" : "Lampen"}`;
      const c = this.ble.counts();
      if (!d.settings.enabled) ble = { state: "off", text: "Ausgabe ist aus" };
      else if (lamps === 0) ble = { state: "off", text: "Noch keine Lampe gepatcht" };
      else if (!this.wantWled(now)) ble = { state: "idle", text: "Wartet auf sACN, Lampen sind frei" };
      else if (c.ready >= lamps) ble = { state: "ok", text: `Verbunden, ${count(lamps)}` };
      else if (c.waiting) ble = { state: "error", text: c.ready ? `${c.ready} von ${count(lamps)} verbunden. ${c.firstError}` : c.firstError };
      else ble = { state: "busy", text: `Verbindet, ${c.ready} von ${count(lamps)} bereit` };
      for (const device of this.bleDevices) bleStates[device.id] = this.ble.status(device.id);
    }

    const wledOnline = {};
    for (const device of devices) wledOnline[device.id] = this.wledOnline.has(device.id) ? this.wledOnline.get(device.id) : null;

    return { hue, wled, wledOnline, ble, bleStates, haNote: this.haNote, sacn: this.sacn.status(now) };
  }

  async shutdown() {
    clearInterval(this._timer);
    this._timer = null;
    await this.stream.stop();
    if (this.ble) await this.ble.shutdown();
  }
}

module.exports = { Engine, mix, strobeHz };
