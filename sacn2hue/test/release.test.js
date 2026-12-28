"use strict";
// Nach dem Freigeben: Presets der WLED-Geräte und die Szene aus Home Assistant.
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const wledApi = require("../src/wled");
const { createHa, connection, parseScenes, scenesFromStates, SCENES_TEMPLATE } = require("../src/ha");
const { Config } = require("../src/config");
const { serve, tempDir } = require("./helpers");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Kleiner Webserver, der mitschreibt, was ankommt. */
async function listen(handler) {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const entry = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString("utf8") };
      seen.push(entry);
      handler(entry, res);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { seen, port: server.address().port, host: `127.0.0.1:${server.address().port}`, close: () => server.close() };
}

// ------------------------------------------------------------ WLED-Zugriff

test("WLED: Presets werden gelesen, leere und fremde Einträge fallen weg", async () => {
  const device = await listen((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ 0: {}, 7: { n: " Aus ", on: false }, 2: { n: "Putzlicht", on: true }, 5: { on: true, bri: 60 }, 251: { n: "zu hoch" }, x: { n: "kein Platz" }, 9: {}, 3: null }));
  });
  try {
    assert.deepEqual(await wledApi.getPresets(device.host), [
      { id: 2, name: "Putzlicht" },
      { id: 5, name: "Preset 5" },
      { id: 7, name: "Aus" },
    ]);
    assert.equal(device.seen[0].url, "/presets.json");
  } finally {
    device.close();
  }
});

test("WLED: Ein Preset wird so abgerufen, wie WLED es erwartet", async () => {
  let status = 200;
  const device = await listen((req, res) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end('{"success":true}');
  });
  try {
    await wledApi.applyPreset(device.host, 7);
    const req = device.seen[0];
    assert.deepEqual([req.method, req.url, req.headers["content-type"], JSON.parse(req.body)], ["POST", "/json/state", "application/json", { ps: 7 }]);
    status = 500;
    await assert.rejects(wledApi.applyPreset(device.host, 7), { code: "refused" });
  } finally {
    device.close();
  }
  await assert.rejects(wledApi.applyPreset(device.host, 7), { code: "unreachable" });
  await assert.rejects(wledApi.getPresets(device.host), { code: "unreachable" });
});

// ---------------------------------------------------- Home-Assistant-Zugang

test("Home Assistant: Zugang als App, über Adresse und Token, oder gar nicht", () => {
  assert.equal(connection({}), null);
  assert.equal(connection({ HA_URL: "http://ha.local:8123" }), null, "ohne Token kein Zugang");
  assert.deepEqual(connection({ SUPERVISOR_TOKEN: "abc" }), { base: "http://supervisor/core/api", token: "abc" });
  assert.deepEqual(connection({ HA_URL: "http://ha.local:8123/", HA_TOKEN: "t" }), { base: "http://ha.local:8123/api", token: "t" });
  // Als App zählt der Zugang des Supervisors, auch wenn nebenbei eine Adresse steht.
  assert.equal(connection({ SUPERVISOR_TOKEN: "abc", HA_URL: "http://x", HA_TOKEN: "t" }).base, "http://supervisor/core/api");
  assert.equal(createHa({}), null);
});

test("Home Assistant: Die Antwort auf die Vorlage wird zu einer sortierten Szenenliste", () => {
  const text = "scene.saal_hell\tSaal hell\nscene.bar\tBar Abend\n\n  scene.ohne_name\t\nlight.keine_szene\tLampe\nUnsinn\nscene.mit_tab\tA\tB\n";
  assert.deepEqual(parseScenes(text), [
    { id: "scene.mit_tab", name: "A B", group: "" },
    { id: "scene.bar", name: "Bar Abend", group: "" },
    { id: "scene.saal_hell", name: "Saal hell", group: "" },
    { id: "scene.ohne_name", name: "scene.ohne_name", group: "" },
  ]);
  assert.deepEqual(parseScenes(""), []);
});

test("Home Assistant: Szenen lesen und auslösen, mit Token und klaren Fehlern", async () => {
  const ha = await listen((req, res) => {
    if (req.headers.authorization !== "Bearer geheim") return res.writeHead(401).end("401: Unauthorized");
    if (req.url === "/api/template") return res.writeHead(200).end("scene.saal_hell\tSaal hell\nscene.alles_aus\tAlles aus\n");
    if (req.url === "/api/services/scene/turn_on") {
      const known = JSON.parse(req.body).entity_id === "scene.saal_hell";
      return res.writeHead(known ? 200 : 400).end("[]");
    }
    res.writeHead(404).end();
  });
  try {
    const api = createHa({ HA_URL: `http://${ha.host}`, HA_TOKEN: "geheim" });
    assert.deepEqual(await api.getScenes(), [
      { id: "scene.alles_aus", name: "Alles aus", group: "" },
      { id: "scene.saal_hell", name: "Saal hell", group: "" },
    ]);
    assert.deepEqual([ha.seen[0].method, ha.seen[0].url, JSON.parse(ha.seen[0].body)], ["POST", "/api/template", { template: SCENES_TEMPLATE }]);

    await api.recallScene("scene.saal_hell");
    assert.deepEqual([ha.seen[1].url, JSON.parse(ha.seen[1].body)], ["/api/services/scene/turn_on", { entity_id: "scene.saal_hell" }]);
    await assert.rejects(api.recallScene("scene.gibt_es_nicht"), { code: "ha", message: /HTTP 400/ });

    const wrong = createHa({ HA_URL: `http://${ha.host}`, HA_TOKEN: "falsch" });
    await assert.rejects(wrong.getScenes(), { code: "unauthorized", message: "Home Assistant lehnt den Zugriff ab." });
  } finally {
    ha.close();
  }
  const gone = createHa({ HA_URL: `http://${ha.host}`, HA_TOKEN: "geheim" });
  await assert.rejects(gone.getScenes(), { code: "unreachable" });
  await assert.rejects(createHa({ HA_URL: "kein url", HA_TOKEN: "t" }).getScenes(), { code: "bad_url" });
});

test("Home Assistant: Nimmt es die Vorlage nicht an, kommen die Szenen aus den Zuständen", async () => {
  const states = [
    { entity_id: "light.saal", state: "on", attributes: { friendly_name: "Saal" } },
    { entity_id: "scene.saal_hell", state: "2026-01-01T00:00:00+00:00", attributes: { friendly_name: "Saal hell" } },
    { entity_id: "scene.ohne_namen", state: "unknown", attributes: {} },
  ];
  const ha = await listen((req, res) => {
    if (req.url === "/api/template") return res.writeHead(400).end('{"message":"Error rendering template"}');
    if (req.url === "/api/states" && req.method === "GET") return res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(states));
    res.writeHead(404).end();
  });
  try {
    const api = createHa({ HA_URL: `http://${ha.host}`, HA_TOKEN: "t" });
    assert.deepEqual(await api.getScenes(), [
      { id: "scene.saal_hell", name: "Saal hell", group: "" },
      { id: "scene.ohne_namen", name: "scene.ohne_namen", group: "" },
    ]);
    assert.deepEqual(ha.seen.map((r) => [r.method, r.url]), [["POST", "/api/template"], ["GET", "/api/states"]]);
    assert.equal(ha.seen[1].headers.authorization, "Bearer t");
  } finally {
    ha.close();
  }
  assert.throws(() => scenesFromStates("<html>"), { code: "ha" });
  assert.deepEqual(scenesFromStates("{}"), []);
});

// ------------------------------------------------------------------ Ablauf

const PRESETS = [{ id: 1, name: "Abendlicht" }, { id: 7, name: "Aus" }];
const HA_SCENES = [{ id: "scene.bar_abend", name: "Bar Abend", group: "" }, { id: "scene.saal_hell", name: "Saal hell", group: "" }];

function fakeBle() {
  return {
    wanted: [],
    update(devices, wanted) { this.wanted = [...wanted]; },
    send() {},
    identify() {},
    status: () => ({ state: "ok", text: "Verbunden" }),
    counts() { return { ready: this.wanted.length, connecting: 0, waiting: 0, firstError: "" }; },
    scan: async () => ({ lamps: [], others: 0 }),
    shutdown: async () => {},
  };
}

/**
 * Oberfläche mit zwei WLED-Strips, einer Bluetooth-Lampe und einem nachgebauten
 * Home Assistant. Mitgeschrieben wird, was nach dem Freigeben abgerufen wird.
 */
async function stage({ withHa = true, failPreset = false, failScene = false, hueApi = {} } = {}) {
  const applied = []; // [ip, preset]
  const recalled = []; // Szenen aus Home Assistant
  const presets = { "10.0.0.60": PRESETS, "10.0.0.61": [{ id: 3, name: "Bar" }] };
  const fakeWled = {
    discover: async () => [],
    probe: async (ip) => ({ ip, name: ip.endsWith("60") ? "Bühne" : "Bar", count: 30, udpPort: 21324, version: "0.15", segments: [] }),
    getPresets: async (ip) => presets[ip].map((p) => ({ ...p })),
    applyPreset: async (ip, id) => {
      if (failPreset) throw new wledApi.WledError("unreachable", `Unter ${ip} antwortet kein WLED-Gerät.`);
      applied.push([ip, id]);
    },
    WledError: wledApi.WledError,
  };
  const ha = withHa
    ? {
        getScenes: async () => HA_SCENES.map((s) => ({ ...s })),
        recallScene: async (id) => {
          if (failScene) throw new Error("Home Assistant ist nicht erreichbar (ECONNREFUSED).");
          recalled.push(id);
        },
      }
    : null;
  const ble = fakeBle();
  const dmx = { 1: new Uint8Array(512).fill(200) };
  const s = await serve({ wledApi: fakeWled, ha, ble, dmx, api: hueApi });
  s.engine.sceneDelayMs = 0;
  s.engine.presetDelayMs = 0;
  const a = (await s.post("/api/wled/add", { ip: "10.0.0.60" })).json.wled[0];
  const b = (await s.post("/api/wled/add", { ip: "10.0.0.61" })).json.wled[1];
  const lamp = (await s.post("/api/ble/add", { address: "99:88:77:66:55:EE", name: "Dream" })).json.ble[0];
  const keys = { a: `wled:${a.id}:0`, b: `wled:${b.id}:0`, ble: `ble:${lamp.id}`, hue: "lampe1" };
  /** Lässt die Ausgabe laufen, so als käme sACN an. */
  const run = () => {
    // Mit Wartezeit: So gilt das Signal auch einen Augenblick nach dem Durchlauf noch.
    s.config.data.settings.releaseSeconds = 2;
    s.sacn.active = true;
    s.engine.tick();
    s.engine.tick();
  };
  /** Nimmt das sACN weg und wartet, bis die Freigabe durch ist. */
  const loseSignal = async () => {
    s.config.data.settings.releaseSeconds = 0;
    s.sacn.active = false;
    await sleep(5);
    s.engine.tick();
    await sleep(30);
  };
  return { ...s, a, b, lamp, keys, applied, recalled, presets, ble, run, loseSignal };
}

test("WLED: Presets stehen beim Gerät, die Wahl wird geprüft und gespeichert", async () => {
  const s = await stage();
  try {
    assert.deepEqual(s.a.presets, PRESETS, "beim Hinzufügen gelesen");
    assert.equal(s.a.preset, null);

    let r = await s.post("/api/wled/preset", { id: s.a.id, preset: 7 });
    assert.deepEqual(r.json.wled[0].preset, { id: 7, name: "Aus" });
    assert.equal(r.json.wled[1].preset, null, "das andere Gerät bleibt, wie es ist");
    r = await s.post("/api/wled/preset", { id: s.a.id, preset: 99 });
    assert.deepEqual([r.status, r.json.error], [400, "bad_preset"]);
    assert.equal((await s.post("/api/wled/preset", { id: "fremd", preset: 7 })).status, 404);

    // Am Gerät umbenannt und ein Preset gelöscht: Der Name zieht nach, die Wahl bleibt.
    s.presets["10.0.0.60"] = [{ id: 7, name: "Dunkel" }];
    r = await s.post("/api/wled/presets", { id: s.a.id });
    assert.deepEqual([r.json.wled[0].presets, r.json.wled[0].preset], [[{ id: 7, name: "Dunkel" }], { id: 7, name: "Dunkel" }]);
    s.presets["10.0.0.60"] = [];
    r = await s.post("/api/wled/presets", { id: s.a.id });
    assert.deepEqual([r.json.wled[0].presets, r.json.wled[0].preset], [[], { id: 7, name: "Dunkel" }], "ein verschwundenes Preset bleibt gewählt und sichtbar");

    // Jetzt abrufen
    r = await s.post("/api/wled/preset/test", { id: s.a.id });
    assert.deepEqual([r.status, s.applied], [200, [["10.0.0.60", 7]]]);
    r = await s.post("/api/wled/preset/test", { id: s.b.id });
    assert.deepEqual([r.status, r.json.error], [409, "no_preset"]);

    // Wieder keines
    r = await s.post("/api/wled/preset", { id: s.a.id, preset: null });
    assert.equal(r.json.wled[0].preset, null);

    // Gespeichert wird beim Gerät, nicht im Projekt.
    await s.post("/api/wled/preset", { id: s.b.id, preset: 3 });
    s.config.saveNow();
    const again = new Config(path.dirname(s.config.file)).load();
    assert.deepEqual(again.data.wled.map((w) => w.preset), [null, { id: 3, name: "Bar" }]);
  } finally {
    s.close();
  }
});

test("WLED: Nach Signalverlust ruft jeder Strip, der Daten bekam, sein Preset ab", async () => {
  const s = await stage({ withHa: false });
  try {
    await s.post("/api/wled/preset", { id: s.a.id, preset: 7 });
    await s.post("/api/wled/preset", { id: s.b.id, preset: 3 });
    await s.post("/api/patch", { key: s.keys.a, dim: { u: 1, a: 1 } }); // nur Strip A ist gepatcht

    s.run();
    assert.deepEqual(s.applied, [], "solange das Pult sendet, wird nichts abgerufen");
    assert.equal(s.engine.status().wled.text, "Sendet, 1 Gruppe");

    await s.loseSignal();
    assert.deepEqual(s.applied, [["10.0.0.60", 7]], "Strip B bekam keine Daten und bleibt in Ruhe");
    assert.deepEqual(s.engine.status().wled, { state: "idle", text: "Wartet auf sACN, Preset „Aus“ abgerufen" });

    // Weitere Durchläufe ohne Signal rufen nichts erneut ab.
    s.engine.tick();
    s.engine.tick();
    await sleep(10);
    assert.equal(s.applied.length, 1);

    // Mit neuem Signal verschwindet der Hinweis, danach beginnt alles von vorn.
    s.run();
    assert.equal(s.engine.status().wled.text, "Sendet, 1 Gruppe");
    await s.post("/api/patch", { key: s.keys.b, dim: { u: 1, a: 2 } });
    s.engine.tick();
    await s.loseSignal();
    assert.deepEqual(s.applied.slice(1).sort(), [["10.0.0.60", 7], ["10.0.0.61", 3]]);
    assert.equal(s.engine.status().wled.text, "Wartet auf sACN, Presets auf 2 Strips abgerufen");
  } finally {
    s.close();
  }
});

test("WLED: Auch das Ausschalten der Ausgabe ruft das Preset ab, ein Strip ohne Preset bleibt in Ruhe", async () => {
  const s = await stage({ withHa: false });
  try {
    await s.post("/api/wled/preset", { id: s.a.id, preset: 1 });
    await s.post("/api/patch", { key: s.keys.a, dim: { u: 1, a: 1 } });
    await s.post("/api/patch", { key: s.keys.b, dim: { u: 1, a: 2 } });
    await s.post("/api/settings", { mode: "always" });
    s.run();
    await s.post("/api/settings", { enabled: false });
    s.engine.tick();
    await sleep(20);
    assert.deepEqual(s.applied, [["10.0.0.60", 1]]);
    assert.equal(s.engine.status().wled.text, "Ausgabe ist aus, Preset „Abendlicht“ abgerufen");

    // Ohne dass je Daten liefen, gibt es nichts abzurufen.
    s.applied.length = 0;
    await s.post("/api/settings", { enabled: true });
    await s.post("/api/patch/clear", {});
    s.run();
    await s.post("/api/settings", { enabled: false });
    s.engine.tick();
    await sleep(20);
    assert.deepEqual(s.applied, []);
  } finally {
    s.close();
  }
});

test("WLED: Das Preset wartet, bis der Strip wieder WLED gehört, und entfällt bei neuem Signal", async () => {
  const s = await stage();
  try {
    const order = [];
    const apply = s.engine.wledApi.applyPreset;
    s.engine.wledApi.applyPreset = async (ip, id) => {
      order.push("preset");
      return apply(ip, id);
    };
    const recall = s.engine.ha.recallScene;
    s.engine.ha.recallScene = async (id) => {
      order.push("szene");
      return recall(id);
    };
    await s.post("/api/ha/scenes/refresh", {});
    await s.post("/api/ha/scene", { id: "scene.saal_hell" });
    await s.post("/api/wled/preset", { id: s.a.id, preset: 7 });
    await s.post("/api/patch", { key: s.keys.a, dim: { u: 1, a: 1 } });
    s.engine.presetDelayMs = 60;

    // Das Signal ist zurück, bevor WLED den Strip wieder führt: nichts wird abgerufen.
    s.run();
    s.config.data.settings.releaseSeconds = 0;
    s.sacn.active = false;
    await sleep(5);
    s.engine.tick();
    await sleep(20);
    assert.deepEqual(order, [], "noch in der Wartezeit");
    s.run();
    await sleep(90);
    assert.deepEqual([order, s.applied, s.recalled], [[], [], []]);

    // Bleibt das Signal weg, kommt erst das Preset, dann die Szene.
    s.config.data.settings.releaseSeconds = 0;
    s.sacn.active = false;
    await sleep(5);
    s.engine.tick();
    await sleep(30);
    assert.deepEqual(order, [], "noch in der Wartezeit");
    await sleep(80);
    assert.deepEqual([order, s.applied, s.recalled], [["preset", "szene"], [["10.0.0.60", 7]], ["scene.saal_hell"]]);
  } finally {
    s.close();
  }
});

test("WLED: Antwortet der Strip nicht, steht das in der Anzeige", async () => {
  const s = await stage({ withHa: false, failPreset: true });
  try {
    await s.post("/api/wled/preset", { id: s.a.id, preset: 7 });
    await s.post("/api/patch", { key: s.keys.a, dim: { u: 1, a: 1 } });
    s.run();
    await s.loseSignal();
    assert.deepEqual(s.engine.status().wled, { state: "error", text: "Preset „Aus“ auf Bühne ließ sich nicht abrufen: Unter 10.0.0.60 antwortet kein WLED-Gerät." });
    const r = await s.post("/api/wled/preset/test", { id: s.a.id });
    assert.deepEqual([r.status, r.json.error], [502, "unreachable"]);
  } finally {
    s.close();
  }
});

test("Home Assistant: Szenen einlesen, wählen, je Projekt merken", async () => {
  const s = await stage();
  try {
    let r = await s.get("/api/state");
    assert.deepEqual(r.json.ha, { available: true, scenes: [], scene: null });
    r = await s.post("/api/ha/scenes/refresh", {});
    assert.deepEqual(r.json.ha.scenes, HA_SCENES);

    r = await s.post("/api/ha/scene", { id: "scene.gibt_es_nicht" });
    assert.deepEqual([r.status, r.json.error], [400, "bad_scene"]);
    r = await s.post("/api/ha/scene", { id: "scene.saal_hell" });
    assert.deepEqual(r.json.ha.scene, { id: "scene.saal_hell", name: "Saal hell", group: "" });

    // Ein neues Projekt nimmt die Szene mit, danach hat jedes seine eigene.
    const first = r.json.projectId;
    r = await s.post("/api/project/create", { name: "Bar" });
    assert.equal(r.json.ha.scene.id, "scene.saal_hell");
    r = await s.post("/api/ha/scene", { id: "scene.bar_abend" });
    r = await s.post("/api/project/select", { id: first });
    assert.equal(r.json.ha.scene.id, "scene.saal_hell");
    r = await s.post("/api/ha/scene", { id: null });
    assert.equal(r.json.ha.scene, null);

    // Gespeichert und wieder geladen
    s.config.saveNow();
    const again = new Config(path.dirname(s.config.file)).load();
    assert.deepEqual(again.data.projects.map((p) => p.haScene && p.haScene.id), [null, "scene.bar_abend"]);
    assert.deepEqual(again.data.haScenes, HA_SCENES);
  } finally {
    s.close();
  }
});

test("Home Assistant: Die Szene folgt auf die Freigabe von WLED, Bluetooth oder Hue", async () => {
  for (const kind of ["a", "ble", "hue"]) {
    const s = await stage();
    try {
      await s.post("/api/ha/scenes/refresh", {});
      await s.post("/api/ha/scene", { id: "scene.saal_hell" });
      await s.post("/api/patch", { key: s.keys[kind], dim: { u: 1, a: 1 } });
      s.run();
      assert.deepEqual(s.recalled, [], `${kind}: solange das Pult sendet, bleibt die Szene aus`);
      assert.equal(s.engine.outputting(), true);
      await s.loseSignal();
      assert.deepEqual(s.recalled, ["scene.saal_hell"], kind);
      assert.deepEqual(s.engine.status().haNote, { ok: true, text: "Szene „Saal hell“ ausgelöst" });
      assert.equal(s.engine.outputting(), false);

      // Weitere Durchläufe ohne Signal lösen nichts erneut aus.
      s.engine.tick();
      await sleep(10);
      assert.equal(s.recalled.length, 1);

      // Neues Signal räumt den Hinweis weg.
      s.run();
      assert.equal(s.engine.status().haNote, null);
    } finally {
      s.close();
    }
  }
});

test("Home Assistant: Ohne Ausgabe keine Szene, und bei schnell zurückkehrendem Signal auch nicht", async () => {
  const s = await stage();
  try {
    await s.post("/api/ha/scenes/refresh", {});
    await s.post("/api/ha/scene", { id: "scene.saal_hell" });

    // Signal kommt und geht, aber nichts ist gepatcht.
    s.run();
    await s.loseSignal();
    assert.deepEqual(s.recalled, []);

    // Das Signal ist zurück, bevor die Pause vorbei ist: Die Geräte gehören wieder dem Pult.
    await s.post("/api/patch", { key: s.keys.a, dim: { u: 1, a: 1 } });
    s.engine.sceneDelayMs = 40;
    s.run();
    s.config.data.settings.releaseSeconds = 0;
    s.sacn.active = false;
    await sleep(5);
    s.engine.tick(); // Freigabe, die Szene steht an
    s.run(); // Signal wieder da
    await sleep(80);
    assert.deepEqual(s.recalled, []);

    // Danach zählt die nächste Freigabe wieder.
    s.engine.sceneDelayMs = 0;
    await s.loseSignal();
    assert.deepEqual(s.recalled, ["scene.saal_hell"]);
  } finally {
    s.close();
  }
});

test("Home Assistant: Die Szene wartet, bis der Hue-Stream abgemeldet ist", async () => {
  const s = await stage();
  try {
    await s.post("/api/ha/scenes/refresh", {});
    await s.post("/api/ha/scene", { id: "scene.saal_hell" });
    await s.post("/api/patch", { key: s.keys.hue, dim: { u: 1, a: 1 } });
    let finish;
    const stop = s.stream.stop.bind(s.stream);
    s.stream.stop = function () {
      stop();
      return new Promise((resolve) => (finish = resolve));
    };
    s.run();
    await s.loseSignal();
    assert.deepEqual(s.recalled, [], "der Stream meldet sich noch ab");
    finish();
    await sleep(30);
    assert.deepEqual(s.recalled, ["scene.saal_hell"]);
  } finally {
    s.close();
  }
});

test("Home Assistant: Szene der Bridge und Szene aus Home Assistant kommen beide", async () => {
  const hueRecalled = [];
  const hueApi = {
    getScenes: async () => [{ id: "s-saal", name: "Saallicht", group: "Bühne" }],
    recallScene: async (bridge, id) => hueRecalled.push(id),
  };
  const s = await stage({ hueApi });
  try {
    await s.post("/api/scenes/refresh", {});
    await s.post("/api/scene", { id: "s-saal" });
    await s.post("/api/ha/scenes/refresh", {});
    await s.post("/api/ha/scene", { id: "scene.bar_abend" });
    await s.post("/api/wled/preset", { id: s.a.id, preset: 7 });
    await s.post("/api/patch", { key: s.keys.hue, dim: { u: 1, a: 1 } });
    await s.post("/api/patch", { key: s.keys.a, dim: { u: 1, a: 2 } });
    s.run();
    await s.loseSignal();
    assert.deepEqual([hueRecalled, s.recalled, s.applied], [["s-saal"], ["scene.bar_abend"], [["10.0.0.60", 7]]]);
  } finally {
    s.close();
  }
});

test("Home Assistant: Jetzt auslösen geht nur, wenn das Pult nichts steuert; Fehler stehen in der Anzeige", async () => {
  const s = await stage({ failScene: true });
  try {
    let r = await s.post("/api/ha/scene/test", {});
    assert.deepEqual([r.status, r.json.message], [409, "Wähl zuerst eine Szene."]);
    await s.post("/api/ha/scenes/refresh", {});
    await s.post("/api/ha/scene", { id: "scene.saal_hell" });
    await s.post("/api/patch", { key: s.keys.ble, dim: { u: 1, a: 1 } });
    s.run();
    r = await s.post("/api/ha/scene/test", {});
    assert.equal(r.status, 409);
    assert.match(r.json.message, /Solange das Pult die Geräte steuert/);

    await s.loseSignal();
    assert.deepEqual(s.engine.status().haNote, { ok: false, text: "Szene „Saal hell“ ließ sich nicht auslösen: Home Assistant ist nicht erreichbar (ECONNREFUSED)." });
    r = await s.post("/api/ha/scene/test", {});
    assert.equal(r.status, 409);
    assert.match(r.json.message, /nicht erreichbar/);
  } finally {
    s.close();
  }
});

test("Ohne Zugang zu Home Assistant fehlt die Auswahl, alles andere läuft", async () => {
  const s = await stage({ withHa: false });
  try {
    const r = await s.get("/api/state");
    assert.equal(r.json.ha.available, false);
    for (const route of ["/api/ha/scenes/refresh", "/api/ha/scene", "/api/ha/scene/test"]) {
      const res = await s.post(route, { id: "scene.x" });
      assert.deepEqual([res.status, res.json.error === "no_ha" || res.status === 409], [409, true], route);
    }
    await s.post("/api/patch", { key: s.keys.a, dim: { u: 1, a: 1 } });
    s.run();
    await s.loseSignal();
    assert.equal(s.engine.status().haNote, null);
  } finally {
    s.close();
  }
});

test("Ein Speicherstand von vor den Presets lädt ohne Verlust", () => {
  const dir = tempDir();
  fs.writeFileSync(
    path.join(dir, "sacn2hue.json"),
    JSON.stringify({
      wled: [{ id: "ab12cd34", ip: "10.0.0.60", name: "Alt", count: 30, udpPort: 21324, version: "0.14", segments: [], grouping: { mode: "all", size: 10 } }],
      projects: [{ id: "p1", name: "Show", areaId: null, patch: { "wled:ab12cd34:0": { dim: { u: 1, a: 1 }, rgb: null, shutter: null } } }],
      projectId: "p1",
    })
  );
  const config = new Config(dir).load();
  assert.deepEqual([config.data.wled[0].presets, config.data.wled[0].preset], [[], null]);
  assert.deepEqual([config.data.haScenes, config.data.haScene, config.data.projects[0].haScene], [[], null, null]);
  assert.deepEqual(config.data.patch["wled:ab12cd34:0"].dim, { u: 1, a: 1 });
});
