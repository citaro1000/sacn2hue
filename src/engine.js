"use strict";
// Rechnet DMX-Werte nach Patch in Lampenfarben um und entscheidet, wann der
// Stream zur Bridge läuft.

const IDENTIFY_MS = 1800;
const IDENTIFY_BLINK_MS = 300;

/**
 * Rechnet 8-Bit-Dimmer und 8-Bit-RGB in die 16-Bit-Werte der Bridge um.
 * Dimmer und Farbe werden multipliziert; 255 × 255 ergibt genau 65535.
 */
function mix(dim, r, g, b) {
  const k = (dim * 65535) / 65025;
  return { r: Math.round(r * k), g: Math.round(g * k), b: Math.round(b * k) };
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
    const p = this.config.data.patch[key];
    return Boolean(p && (p.dim || p.rgb));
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

    const frame = [];
    const live = {};
    if (area) {
      for (const ch of area.channels) {
        const p = patch[ch.key];
        const patched = Boolean(p && (p.dim || p.rgb));
        const until = this.identifying.get(ch.key);
        if (until !== undefined && now >= until) this.identifying.delete(ch.key);
        const identify = until !== undefined && now < until;
        if (!patched && !identify) continue;

        // Ohne Dimmer läuft die Lampe voll, ohne RGB leuchtet sie weiß.
        let dim = 255, r = 255, g = 255, b = 255;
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
          live[ch.key] = [dim, r, g, b];
        }

        if (identify) {
          const on = Math.floor((until - now) / IDENTIFY_BLINK_MS) % 2 === 1;
          const v = on ? 65535 : 0;
          frame.push({ id: ch.id, r: v, g: v, b: v });
        } else {
          const out = mix(dim, r, g, b);
          frame.push({ id: ch.id, r: out.r, g: out.g, b: out.b });
        }
      }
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

module.exports = { Engine, mix };
