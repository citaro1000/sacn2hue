"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { Engine, mix, strobeHz } = require("../src/engine");
const { buildFrame } = require("../src/hue-stream");

test("Dimmer mal Farbe füllt genau 16 Bit", () => {
  assert.deepEqual(mix(255, 255, 255, 255), { r: 65535, g: 65535, b: 65535 });
  assert.deepEqual(mix(0, 255, 255, 255), { r: 0, g: 0, b: 0 });
  assert.deepEqual(mix(255, 0, 128, 255), { r: 0, g: 32896, b: 65535 });
  const half = mix(128, 255, 0, 0);
  assert.ok(Math.abs(half.r - 32896) <= 1);
});

test("HueStream-Nachricht hat das Format der Bridge", () => {
  const area = "01234567-89ab-cdef-0123-456789abcdef";
  const buf = buildFrame(area, 7, [
    { id: 0, r: 65535, g: 0, b: 1 },
    { id: 5, r: 258, g: 772, b: 1286 },
  ]);
  assert.equal(buf.length, 52 + 14);
  assert.equal(buf.toString("ascii", 0, 9), "HueStream");
  assert.deepEqual([...buf.subarray(9, 16)], [2, 0, 7, 0, 0, 0, 0]);
  assert.equal(buf.toString("ascii", 16, 52), area);
  assert.deepEqual([...buf.subarray(52, 59)], [0, 0xff, 0xff, 0, 0, 0, 1]);
  assert.deepEqual([...buf.subarray(59, 66)], [5, 1, 2, 3, 4, 5, 6]);
});

test("mehr als 20 Kanäle schickt die Nachricht nicht", () => {
  const many = Array.from({ length: 25 }, (_, i) => ({ id: i, r: 0, g: 0, b: 0 }));
  assert.equal(buildFrame("x".repeat(36), 0, many).length, 52 + 20 * 7);
});

// Attrappen für Empfänger und Stream
function setup({ patch, mode = "auto", enabled = true, dmx = {}, strobe }) {
  const config = {
    rev: 1,
    changed() {},
    data: {
      bridge: { ip: "10.0.0.2", username: "u", clientkey: "00", appId: "app" },
      areas: [{ id: "area", name: "Bühne", channels: [
        { id: 0, key: "a", name: "A", deviceId: "dev-a" },
        { id: 1, key: "b", name: "B", deviceId: "dev-b" },
        { id: 2, key: "c", name: "C", deviceId: "dev-c" },
      ] }],
      areaId: "area",
      patch,
      settings: { enabled, mode, releaseSeconds: 5, fps: 50, ...(strobe ? { strobe } : {}) },
    },
  };
  const sacn = {
    universes: null,
    active: true,
    setUniverses(u) { this.universes = [...u].sort(); },
    getDmx(u) { return dmx[u] ? { data: dmx[u], active: this.active } : null; },
    status() { return { universes: [] }; },
  };
  const stream = {
    wanted: false, state: "idle", connected: false, frames: [], calls: [],
    start(bridge, areaId) { this.wanted = true; this.state = "streaming"; this.connected = true; this.calls.push(["start", areaId]); },
    stop() { this.wanted = false; this.state = "idle"; this.connected = false; this.calls.push(["stop"]); return Promise.resolve(); },
    send(frame) { if (this.connected) this.frames.push(frame); },
  };
  const identified = [];
  const api = { identify: async (bridge, id) => identified.push(id) };
  const engine = new Engine({ config, sacn, stream, api });
  return { engine, config, sacn, stream, identified };
}

const universe = (...values) => {
  const d = new Uint8Array(512);
  d.set(values);
  return d;
};

test("Dimmer und RGB werden getrennt gepatcht und verrechnet", () => {
  const { engine, sacn, stream } = setup({
    patch: {
      a: { dim: { u: 1, a: 1 }, rgb: { u: 2, a: 10 } }, // Dimmer und Farbe aus verschiedenen Universen
      b: { dim: null, rgb: { u: 1, a: 2 } }, // nur Farbe: läuft voll
      // c bleibt ungepatcht
    },
    dmx: { 1: universe(128, 255, 0, 51), 2: (() => { const d = new Uint8Array(512); d.set([255, 255, 0], 9); return d; })() },
  });
  engine.syncUniverses();
  assert.deepEqual(sacn.universes, [1, 2]);

  engine.tick(); // erster Durchlauf startet den Stream
  engine.tick();
  const frame = stream.frames.at(-1);
  assert.equal(frame.length, 2); // Lampe c fehlt
  assert.deepEqual(frame[0], { id: 0, ...mix(128, 255, 255, 0) });
  assert.deepEqual(frame[1], { id: 1, r: 65535, g: 0, b: 51 * 257 });
  assert.deepEqual(engine.live.a, [128, 255, 255, 0, 0]);
  assert.equal(engine.live.c, undefined);
});

test("nur Dimmer gepatcht ergibt gedimmtes Weiß", () => {
  const { engine, stream } = setup({ patch: { c: { dim: { u: 1, a: 4 }, rgb: null } }, dmx: { 1: universe(0, 0, 0, 255) } });
  engine.tick();
  engine.tick();
  assert.deepEqual(stream.frames.at(-1), [{ id: 2, r: 65535, g: 65535, b: 65535 }]);
});

test("Stream folgt dem sACN-Signal und gibt die Lampen wieder frei", () => {
  const { engine, sacn, stream } = setup({ patch: { a: { dim: { u: 1, a: 1 }, rgb: null } }, dmx: { 1: universe(255) } });
  const realNow = Date.now;
  let now = 1_000_000;
  Date.now = () => now;
  try {
    sacn.active = false;
    engine.tick();
    assert.equal(stream.wanted, false); // ohne Signal kein Stream

    sacn.active = true;
    engine.tick();
    assert.deepEqual(stream.calls, [["start", "area"]]);

    sacn.active = false;
    now += 4000;
    engine.tick();
    assert.equal(stream.wanted, true); // Wartezeit läuft noch
    now += 2000;
    engine.tick();
    assert.equal(stream.wanted, false); // freigegeben
    assert.deepEqual(stream.calls.at(-1), ["stop"]);
  } finally {
    Date.now = realNow;
  }
});

test("„Letzten Wert halten“ streamt auch ohne Signal, „Ausgabe aus“ nie", () => {
  const always = setup({ patch: { a: { dim: { u: 1, a: 1 }, rgb: null } }, mode: "always" });
  always.sacn.active = false;
  always.engine.tick();
  assert.equal(always.stream.wanted, true);

  const off = setup({ patch: { a: { dim: { u: 1, a: 1 }, rgb: null } }, mode: "always", enabled: false });
  off.engine.tick();
  assert.equal(off.stream.wanted, false);

  const unpatched = setup({ patch: {}, mode: "always" });
  unpatched.engine.tick();
  assert.equal(unpatched.stream.wanted, false);
});

test("Blinken: im Stream über die Farbwerte, sonst über die Bridge", async () => {
  const live = setup({ patch: { a: { dim: { u: 1, a: 1 }, rgb: null } }, dmx: { 1: universe(10) } });
  live.engine.tick();
  await live.engine.identify("c"); // ungepatchte Lampe blinkt trotzdem mit
  live.engine.tick();
  const frame = live.stream.frames.at(-1);
  assert.equal(frame.length, 2);
  assert.ok(frame[1].r === 0 || frame[1].r === 65535);
  assert.deepEqual(live.identified, []);

  const idle = setup({ patch: {}, dmx: {} });
  await idle.engine.identify("b");
  assert.deepEqual(idle.identified, ["dev-b"]);
  await assert.rejects(() => idle.engine.identify("gibt-es-nicht"));
});

test("Shutter reagiert nur im eingestellten DMX-Bereich", () => {
  const range = { from: 20, to: 120, minHz: 2, maxHz: 12 };
  assert.equal(strobeHz(0, range), 0);
  assert.equal(strobeHz(19, range), 0); // knapp darunter: offen
  assert.equal(strobeHz(20, range), 2); // untere Grenze: langsamster Strobe
  assert.equal(strobeHz(70, range), 7); // Mitte
  assert.equal(strobeHz(120, range), 12); // obere Grenze: schnellster Strobe
  assert.equal(strobeHz(121, range), 0); // darüber wieder offen
  assert.equal(strobeHz(255, range), 0);
  assert.equal(strobeHz(50, { from: 50, to: 50, minHz: 1, maxHz: 8 }), 8); // Bereich aus einem Wert
});

/** Lässt die Engine mit festem Takt laufen und sammelt, ob Lampe 0 leuchtet. */
function run(engine, stream, ticks, stepMs = 20) {
  const realNow = Date.now;
  let now = 5_000_000;
  Date.now = () => now;
  const lit = [];
  try {
    for (let i = 0; i < ticks; i++) {
      engine.tick();
      const frame = stream.frames.at(-1);
      if (frame) lit.push(frame[0].r > 0);
      now += stepMs;
    }
  } finally {
    Date.now = realNow;
  }
  return lit;
}

test("Strobe blitzt in der eingestellten Frequenz und beginnt mit einem Blitz", () => {
  const data = universe(255, 100); // Dimmer voll, Shutter 100
  const { engine, stream } = setup({
    patch: { a: { dim: { u: 1, a: 1 }, rgb: null, shutter: { u: 1, a: 2 } } },
    dmx: { 1: data },
    strobe: { from: 100, to: 200, minHz: 5, maxHz: 10 }, // Wert 100 -> 5 Hz
  });
  const lit = run(engine, stream, 50); // 50 Durchläufe zu 20 ms: eine Sekunde
  assert.equal(lit[0], true); // erstes Bild ist ein Blitz
  const flashes = lit.filter((on, i) => on && !lit[i - 1]).length;
  assert.equal(flashes, 5); // 5 Hz: fünf Blitze pro Sekunde
  const share = lit.filter(Boolean).length / lit.length;
  assert.ok(share > 0.4 && share < 0.6, `Leuchtanteil ${share}`);
  assert.equal(engine.live.a[4], 5); // Frequenz für die Anzeige
});

test("außerhalb des Bereichs bleibt die Lampe offen, ohne Shutter-Adresse sowieso", () => {
  const strobe = { from: 100, to: 200, minHz: 5, maxHz: 10 };
  for (const value of [0, 99, 201, 255]) {
    const { engine, stream } = setup({
      patch: { a: { dim: { u: 1, a: 1 }, rgb: null, shutter: { u: 1, a: 2 } } },
      dmx: { 1: universe(255, value) },
      strobe,
    });
    const lit = run(engine, stream, 30);
    assert.ok(lit.every(Boolean), `Shutter-Wert ${value} darf nicht blitzen`);
    assert.equal(engine.live.a[4], 0);
  }
  const plain = setup({ patch: { a: { dim: { u: 1, a: 1 }, rgb: null } }, dmx: { 1: universe(255, 150) }, strobe });
  assert.ok(run(plain.engine, plain.stream, 30).every(Boolean));
});

test("Lampen am selben Shutter-Kanal blitzen gemeinsam, nur Shutter gepatcht blitzt weiß", () => {
  const { engine, stream, sacn } = setup({
    patch: {
      a: { dim: null, rgb: null, shutter: { u: 3, a: 7 } },
      b: { dim: null, rgb: { u: 1, a: 1 }, shutter: { u: 3, a: 7 } },
    },
    dmx: { 1: universe(0, 0, 255), 3: (() => { const d = new Uint8Array(512); d[6] = 255; return d; })() },
  });
  engine.syncUniverses();
  assert.deepEqual(sacn.universes, [1, 3]); // das Universum des Shutters wird mit abonniert
  const realNow = Date.now;
  let now = 7_000_000;
  Date.now = () => now;
  try {
    for (let i = 0; i < 40; i++) {
      engine.tick();
      const frame = stream.frames.at(-1);
      if (frame) {
        assert.equal(frame[0].r > 0, frame[1].b > 0, "beide Lampen im selben Takt");
        if (frame[0].r > 0) assert.deepEqual(frame[0], { id: 0, r: 65535, g: 65535, b: 65535 });
      }
      now += 20;
    }
  } finally {
    Date.now = realNow;
  }
});

test("Frequenz ändern verschiebt den Takt nicht sprunghaft", () => {
  const data = universe(255, 100);
  const { engine, stream } = setup({
    patch: { a: { dim: { u: 1, a: 1 }, rgb: null, shutter: { u: 1, a: 2 } } },
    dmx: { 1: data },
    strobe: { from: 100, to: 200, minHz: 2, maxHz: 12 },
  });
  const realNow = Date.now;
  let now = 9_000_000;
  Date.now = () => now;
  const lit = [];
  try {
    for (let i = 0; i < 200; i++) {
      data[1] = 100 + Math.floor(i / 2); // Shutter fährt langsam hoch: 2 Hz bis 12 Hz
      engine.tick();
      const frame = stream.frames.at(-1);
      if (frame) lit.push(frame[0].r > 0);
      now += 20;
    }
  } finally {
    Date.now = realNow;
  }
  // Kein Blitz und keine Pause dauert länger als eine halbe Periode der langsamsten Frequenz (250 ms = 13 Bilder).
  let runLength = 1, longest = 1;
  for (let i = 1; i < lit.length; i++) {
    runLength = lit[i] === lit[i - 1] ? runLength + 1 : 1;
    longest = Math.max(longest, runLength);
  }
  assert.ok(longest <= 14, `längste Phase ${longest} Bilder`);
});
