"use strict";
// Rechnet DMX-Werte nach Patch in Lampenfarben um und entscheidet, wann der
// Stream zur Bridge läuft.

const { DEFAULTS } = require("./config");

const IDENTIFY_MS = 1800;
const IDENTIFY_BLINK_MS = 300;
// Anteil einer Blitzperiode, in dem die Lampe leuchtet.
const STROBE_DUTY = 0.5;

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
  constructor({ config, sacn, stream, api }) {
    this.config = config;
    this.sacn = sacn;
    this.stream = stream;
    this.api = api;
    this.live = {};
    this.lastSignal = -Infinity;
    this.identifying = new Map();
    // Fortschritt der Blitzperiode (0 bis 1) je Shutter-Adresse
    this.phases = new Map();
    this._lastTick = 0;
    this._timer = null;
    this._fps = 0;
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

  patchedCount() {
    const area = this.area;
    return area ? area.channels.filter((ch) => this.isPatched(ch.key)).length : 0;
  }

  /** Teilt dem Empfänger mit, welche Universen der aktuelle Patch braucht. */
  syncUniverses() {
    const universes = new Set();
    const area = this.area;
    if (area) {
      for (const ch of area.channels) {
        const p = this.config.data.patch[ch.key];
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

    const frame = [];
    const live = {};
    if (area) {
      for (const ch of area.channels) {
        const p = patch[ch.key];
        const patched = hasPatch(p);
        const until = this.identifying.get(ch.key);
        if (until !== undefined && now >= until) this.identifying.delete(ch.key);
        const identify = until !== undefined && now < until;
        if (!patched && !identify) continue;

        // Ohne Dimmer läuft die Lampe voll, ohne RGB leuchtet sie weiß,
        // ohne Shutter bleibt sie offen.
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
          live[ch.key] = [dim, r, g, b, Math.round(hz * 10) / 10];
        }

        if (identify) {
          const on = Math.floor((until - now) / IDENTIFY_BLINK_MS) % 2 === 1;
          const v = on ? 65535 : 0;
          frame.push({ id: ch.id, r: v, g: v, b: v });
        } else if (!open) {
          frame.push({ id: ch.id, r: 0, g: 0, b: 0 });
        } else {
          const out = mix(dim, r, g, b);
          frame.push({ id: ch.id, r: out.r, g: out.g, b: out.b });
        }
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

    const want = this.wantStream(now);
    if (want && !this.stream.wanted) {
      this.stream.start(this.config.data.bridge, area.id);
    } else if (!want && this.stream.wanted) {
      this.stream.stop();
    }

    if (frame.length) this.stream.send(frame);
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

  /** Lässt eine Lampe blinken, damit man sie im Raum findet. */
  async identify(key) {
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

    return { hue, sacn: this.sacn.status(now) };
  }

  async shutdown() {
    clearInterval(this._timer);
    this._timer = null;
    await this.stream.stop();
  }
}

module.exports = { Engine, mix, strobeHz };
