"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const dgram = require("node:dgram");
const wledApi = require("../src/wled");
const { splitGroups, checkGrouping, buildPackets, probe, WledOutput } = wledApi;
const { serve } = require("./helpers");

const device = (extra = {}) => ({
  id: "abcd", ip: "10.0.0.60", name: "Strip", count: 30, udpPort: 21324, segments: [],
  grouping: { mode: "all", size: 10 }, ...extra,
});

test("Aufteilung: ganzer Strip, gleich große Gruppen, Segmente", () => {
  assert.deepEqual(splitGroups(device()), [{ key: "wled:abcd:0", name: "Strip", start: 0, stop: 30 }]);

  const bySize = splitGroups(device({ count: 25, grouping: { mode: "size", size: 10 } }));
  assert.deepEqual(bySize.map((g) => [g.start, g.stop]), [[0, 10], [10, 20], [20, 25]]); // letzte Gruppe ist kürzer
  assert.deepEqual(bySize.map((g) => g.key), ["wled:abcd:0", "wled:abcd:1", "wled:abcd:2"]);
  assert.equal(bySize[1].name, "Strip, Gruppe 2");

  const bySegment = splitGroups(device({
    grouping: { mode: "segments", size: 10 },
    segments: [{ start: 0, stop: 12, name: "Links" }, { start: 12, stop: 40, name: "Rechts" }],
  }));
  assert.deepEqual(bySegment.map((g) => [g.name, g.start, g.stop]), [["Strip, Links", 0, 12], ["Strip, Rechts", 12, 30]]); // auf die LED-Anzahl gekürzt

  // Segmente gewählt, aber keine vorhanden: ein Stück
  assert.equal(splitGroups(device({ grouping: { mode: "segments", size: 10 } })).length, 1);
});

test("Aufteilung wird geprüft: Größe, Höchstzahl, fehlende Segmente", () => {
  const d = device({ count: 300 });
  assert.deepEqual(checkGrouping(d, { mode: "size", size: 30 }), { mode: "size", size: 30 });
  assert.throws(() => checkGrouping(d, { mode: "size", size: 0 }), (e) => e.code === "bad_size");
  assert.throws(() => checkGrouping(d, { mode: "size", size: 301 }), (e) => e.code === "bad_size");
  assert.throws(() => checkGrouping(d, { mode: "size", size: 2 }), /mindestens 3 LEDs/); // 300 LEDs, höchstens 100 Gruppen
  assert.throws(() => checkGrouping(d, { mode: "segments" }), (e) => e.code === "no_segments");
  assert.throws(() => checkGrouping(d, { mode: "quer" }), (e) => e.code === "bad_grouping");
  assert.equal(checkGrouping(d, { mode: "all" }).mode, "all");
});

test("UDP-Pakete im Format DNRGB, lange Strips in mehreren Paketen", () => {
  const one = buildPackets(Uint8Array.from([1, 2, 3, 4, 5, 6]));
  assert.equal(one.length, 1);
  assert.deepEqual([...one[0]], [4, 2, 0, 0, 1, 2, 3, 4, 5, 6]); // Format 4, 2 s bis zur Freigabe, ab LED 0

  const pixels = new Uint8Array(1000 * 3);
  pixels[489 * 3] = 77; // erste LED des zweiten Pakets
  pixels[999 * 3 + 2] = 99; // letzte LED
  const many = buildPackets(pixels);
  assert.deepEqual(many.map((p) => [p.readUInt16BE(2), (p.length - 4) / 3]), [[0, 489], [489, 489], [978, 22]]);
  assert.equal(many[1][4], 77);
  assert.equal(many[2][many[2].length - 1], 99);
});

test("liest ein WLED-Gerät und erkennt, wenn dort keines antwortet", async () => {
  const server = http.createServer((req, res) => {
    const body = {
      "/json/info": { ver: "0.15.0", name: "Bühne hinten", udpport: 21999, leds: { count: 144 } },
      "/json/state": { on: true, seg: [{ id: 0, start: 0, stop: 72 }, { id: 1, start: 72, stop: 144, n: "Rechts" }, { id: 2, start: 144, stop: 144 }] },
      "/kein-wled/json/info": { hello: "world" },
    }[req.url];
    res.writeHead(body ? 200 : 404, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body || {}));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const host = `127.0.0.1:${server.address().port}`;
  try {
    const info = await probe(host);
    assert.equal(info.name, "Bühne hinten");
    assert.equal(info.count, 144);
    assert.equal(info.udpPort, 21999);
    assert.deepEqual(info.segments, [{ start: 0, stop: 72, name: "Segment 0" }, { start: 72, stop: 144, name: "Rechts" }]); // leeres Segment fällt weg
  } finally {
    server.close();
  }
  await assert.rejects(() => probe(host), (e) => e.code === "unreachable"); // Server ist zu
});

test("sendet die Pakete wirklich per UDP an den Port des Geräts", async () => {
  const rx = dgram.createSocket("udp4");
  await new Promise((resolve) => rx.bind(0, "127.0.0.1", resolve));
  const got = new Promise((resolve) => rx.once("message", resolve));
  const out = new WledOutput();
  out.send({ ip: "127.0.0.1:8081", udpPort: rx.address().port }, Uint8Array.from([9, 8, 7]));
  const msg = await got;
  out.close();
  rx.close();
  assert.deepEqual([...msg], [4, 2, 0, 0, 9, 8, 7]);
});

// ------------------------------------------------- Zusammenspiel mit dem Patch

function fakeWled(infoByIp) {
  return {
    discover: async () => Object.values(infoByIp).map((d) => ({ ip: d.ip, name: d.name, count: d.count })),
    probe: async (ip) => {
      if (!infoByIp[ip]) throw new wledApi.WledError("unreachable", `Unter ${ip} antwortet kein WLED-Gerät.`);
      return { ...infoByIp[ip], segments: infoByIp[ip].segments.map((s) => ({ ...s })) };
    },
    getPresets: async () => [],
    applyPreset: async () => {},
    WledError: wledApi.WledError,
  };
}
const universe = (...values) => {
  const d = new Uint8Array(512);
  d.set(values);
  return d;
};
const led = (pixels, i) => [pixels[i * 3], pixels[i * 3 + 1], pixels[i * 3 + 2]];

test("WLED-Gruppen lassen sich wie Lampen patchen und füllen ihren Abschnitt", async () => {
  const strips = { "10.0.0.60": { ip: "10.0.0.60", name: "Strip", count: 30, udpPort: 21324, version: "0.15", segments: [] } };
  // Kanäle: 1 Dimmer (50 %), 2–4 RGB rot, 5–7 RGB blau, 8 Shutter (offen)
  const { config, engine, sacn, sent, post, close } = await serve({ wledApi: fakeWled(strips), dmx: { 1: universe(128, 255, 0, 0, 0, 0, 255, 0) } });
  try {
    let res = await post("/api/wled/add", { ip: "10.0.0.60" });
    assert.equal(res.status, 200);
    const id = res.json.wled[0].id;
    assert.deepEqual(res.json.fixtures.map((g) => [g.kind, g.title, g.items.length]), [["hue", "Hue: Bühne", 1], ["wled", "WLED: Strip", 1]]);
    assert.equal((await post("/api/wled/add", { ip: "10.0.0.60" })).status, 409); // doppelt
    assert.equal((await post("/api/wled/add", { ip: "10.0.0.99" })).status, 502); // antwortet nicht

    res = await post("/api/wled/update", { id, grouping: { mode: "size", size: 10 } });
    const keys = res.json.fixtures[1].items.map((i) => i.key);
    assert.equal(keys.length, 3);
    assert.equal(res.json.wled[0].groups, 3);

    await post("/api/patch", { key: keys[0], dim: { u: 1, a: 1 }, rgb: { u: 1, a: 2 } }); // Dimmer und Farbe
    await post("/api/patch", { key: keys[1], rgb: { u: 1, a: 5 } }); // nur Farbe: volle Helligkeit
    assert.deepEqual(sacn.universes, [1]);
    assert.equal((await post("/api/patch", { key: "wled:fremd:0", dim: { u: 1, a: 1 } })).status, 400);

    engine.tick();
    const frame = sent.at(-1);
    assert.equal(frame.device.id, id);
    assert.equal(frame.pixels.length, 90);
    assert.deepEqual(led(frame.pixels, 0), [128, 0, 0]); // Rot mit halbem Dimmer
    assert.deepEqual(led(frame.pixels, 9), [128, 0, 0]);
    assert.deepEqual(led(frame.pixels, 10), [0, 0, 255]); // Blau, voll
    assert.deepEqual(led(frame.pixels, 19), [0, 0, 255]);
    assert.deepEqual(led(frame.pixels, 20), [0, 0, 0]); // dritte Gruppe ohne Adresse bleibt dunkel
    assert.deepEqual(engine.live[keys[0]], [128, 255, 0, 0, 0]);
    assert.equal(engine.status().wled.text, "Sendet, 2 Gruppen");

    // Ohne sACN bekommt der Strip nach der Wartezeit keine Daten mehr.
    sacn.active = false;
    engine.lastSignal = -Infinity;
    const before = sent.length;
    engine.tick();
    assert.equal(sent.length, before);
    assert.equal(engine.status().wled.text, "Wartet auf sACN, Strips sind frei");

    // Blinken schickt trotzdem Daten, auch an eine Gruppe ohne Adresse.
    res = await post("/api/identify", { key: keys[2] });
    assert.equal(res.status, 200);
    engine.tick();
    assert.equal(sent.length, before + 1);
    const blink = led(sent.at(-1).pixels, 25);
    assert.ok(blink.every((v) => v === 0) || blink.every((v) => v === 255));

    // Der Patch der WLED-Gruppen gehört zum Projekt.
    await post("/api/project/create", { name: "Leer" });
    assert.deepEqual(config.data.patch, {});
    assert.equal(config.data.wled.length, 1); // das Gerät selbst bleibt für alle Projekte
  } finally {
    close();
  }
});

test("Strobe und Sammelaktionen gelten auch für WLED-Gruppen", async () => {
  const strips = { "10.0.0.60": { ip: "10.0.0.60", name: "Strip", count: 20, udpPort: 21324, version: "0.15", segments: [] } };
  const data = universe();
  const { config, engine, sent, post, close } = await serve({ wledApi: fakeWled(strips), dmx: { 1: data, 3: data } });
  try {
    const id = (await post("/api/wled/add", { ip: "10.0.0.60" })).json.wled[0].id;
    await post("/api/wled/update", { id, grouping: { mode: "size", size: 5 } });

    // Fortlaufend patchen nur für dieses Gerät, 5 Kanäle je Gruppe ab 3.101
    let res = await post("/api/patch/auto", { start: { u: 3, a: 101 }, layout: "dimrgbshutter", scope: `wled:${id}` });
    const keys = res.json.fixtures[1].items.map((i) => i.key);
    assert.deepEqual(res.json.patch[keys[0]], { dim: { u: 3, a: 101 }, rgb: { u: 3, a: 102 }, shutter: { u: 3, a: 105 } });
    assert.deepEqual(res.json.patch[keys[3]].dim, { u: 3, a: 116 });
    assert.equal(res.json.patch.lampe1, undefined); // die Hue-Lampe bleibt unberührt

    // Erste Gruppe: weiß, voll, Shutter im Strobe-Bereich
    data.set([255, 255, 255, 255, 255], 100);
    const realNow = Date.now;
    let now = 3_000_000;
    Date.now = () => now;
    const lit = [];
    try {
      for (let i = 0; i < 50; i++) {
        engine.tick();
        lit.push(sent.at(-1).pixels[0] > 0);
        now += 20;
      }
    } finally {
      Date.now = realNow;
    }
    assert.equal(lit.filter((on, i) => on && !lit[i - 1]).length, 10); // Shutter 255: 10 Blitze pro Sekunde

    // Leeren nur für die Hue-Lampen lässt die WLED-Gruppen stehen.
    await post("/api/patch", { key: "lampe1", dim: { u: 1, a: 1 } });
    res = await post("/api/patch/clear", { scope: "hue" });
    assert.equal(res.json.patch.lampe1, undefined);
    assert.ok(res.json.patch[keys[0]]);
    res = await post("/api/patch/clear", { scope: "all" });
    assert.deepEqual(res.json.patch, {});

    res = await post("/api/wled/remove", { id });
    assert.deepEqual(res.json.wled, []);
    assert.equal(config.data.wled.length, 0);
    assert.equal((await post("/api/wled/remove", { id })).status, 404);
  } finally {
    close();
  }
});

test("Segmente aus WLED, geänderte LED-Anzahl und ausgefallene Geräte", async () => {
  const strips = {
    "10.0.0.60": { ip: "10.0.0.60", name: "Strip", count: 40, udpPort: 21324, version: "0.15",
      segments: [{ start: 0, stop: 15, name: "Links" }, { start: 15, stop: 40, name: "Rechts" }] },
    "10.0.0.61": { ip: "10.0.0.61", name: "Ohne", count: 10, udpPort: 21324, version: "0.15", segments: [] },
  };
  const { engine, post, close } = await serve({ wledApi: fakeWled(strips), dmx: { 1: universe(255) } });
  try {
    const id = (await post("/api/wled/add", { ip: "10.0.0.60" })).json.wled[0].id;
    const other = (await post("/api/wled/add", { ip: "10.0.0.61" })).json.wled[1].id;

    let res = await post("/api/wled/update", { id, grouping: { mode: "segments" } });
    assert.deepEqual(res.json.fixtures[1].items.map((i) => [i.name, i.leds]), [["Strip, Links", 15], ["Strip, Rechts", 25]]);
    res = await post("/api/wled/update", { id: other, grouping: { mode: "segments" } });
    assert.equal(res.status, 409);
    assert.match(res.json.message, /keine Segmente/);

    // In WLED wurde umgebaut: weniger LEDs, anderer Name.
    strips["10.0.0.60"].count = 20;
    strips["10.0.0.60"].name = "Strip neu";
    strips["10.0.0.60"].segments = [{ start: 0, stop: 20, name: "Alles" }];
    delete strips["10.0.0.61"]; // dieses Gerät ist ausgefallen
    await post("/api/patch", { key: `wled:${id}:0`, dim: { u: 1, a: 1 } });
    await engine.pollWled();
    assert.deepEqual(engine.fixtureGroups()[1].items.map((i) => [i.name, i.leds]), [["Strip neu, Alles", 20]]);
    const status = engine.status();
    assert.equal(status.wledOnline[id], true);
    assert.equal(status.wledOnline[other], false);
    assert.equal(status.wled.text, "Wartet auf sACN, Strips sind frei. Nicht erreichbar: Ohne");
    assert.equal(status.wled.state, "busy");
    engine.tick(); // sACN liegt an
    assert.equal(engine.status().wled.text, "Sendet, 1 Gruppe. Nicht erreichbar: Ohne");
  } finally {
    close();
  }
});
