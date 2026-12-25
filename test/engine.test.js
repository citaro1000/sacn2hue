"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { Engine, mix } = require("../src/engine");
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
function setup({ patch, mode = "auto", enabled = true, dmx = {} }) {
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
      settings: { enabled, mode, releaseSeconds: 5, fps: 50 },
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
  assert.deepEqual(engine.live.a, [128, 255, 255, 0]);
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
