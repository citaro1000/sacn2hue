"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { mapScenes } = require("../src/hue-api");
const { Config } = require("../src/config");
const { serve } = require("./helpers");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const SCENES = [
  { id: "s-saal", name: "Saallicht", group: "Bühne" },
  { id: "s-putz", name: "Putzlicht", group: "Bühne" },
  { id: "s-bar", name: "Gedimmt", group: "Bar" },
];

/**
 * Oberfläche mit einer gepatchten Lampe, anliegendem sACN und einer Bridge,
 * die mitschreibt, welche Szenen ausgelöst werden.
 */
async function stage({ fail = false } = {}) {
  const recalled = [];
  const api = {
    getScenes: async () => SCENES,
    recallScene: async (bridge, id) => {
      if (fail) throw new Error("Die Bridge meldet einen Fehler: not found");
      recalled.push(id);
    },
  };
  const dmx = { 1: new Uint8Array(512).fill(200) };
  const s = await serve({ api, dmx });
  s.engine.sceneDelayMs = 0;
  s.config.data.settings.releaseSeconds = 0;
  await s.post("/api/scenes/refresh", {});
  await s.post("/api/patch", { key: "lampe1", dim: { u: 1, a: 1 } });
  /** Lässt den Stream anlaufen, so als käme sACN an. */
  const run = () => {
    s.sacn.active = true;
    s.engine.tick(); // meldet den Stream an
    s.engine.tick(); // sieht ihn laufen
    assert.equal(s.stream.wanted, true);
  };
  /** Nimmt das sACN weg und wartet, bis die Freigabe durch ist. */
  const loseSignal = async () => {
    s.sacn.active = false;
    await sleep(5);
    s.engine.tick();
    await sleep(30);
  };
  return { ...s, recalled, run, loseSignal };
}

test("Szenen: Antworten der Bridge werden nach Raum und Name sortiert", () => {
  const scenes = [
    { id: "3", metadata: { name: "Zeta" }, group: { rid: "r1", rtype: "room" } },
    { id: "1", metadata: { name: "Alpha" }, group: { rid: "z1", rtype: "zone" } },
    { id: "2", metadata: { name: "Beta" }, group: { rid: "r1", rtype: "room" } },
    { id: "4", metadata: {}, group: { rid: "weg", rtype: "room" } },
    { metadata: { name: "ohne Kennung" } },
  ];
  const rooms = [{ id: "r1", metadata: { name: "Bühne" } }];
  const zones = [{ id: "z1", metadata: { name: "Bar" } }];
  assert.deepEqual(mapScenes(scenes, rooms, zones), [
    { id: "4", name: "Szene", group: "" },
    { id: "1", name: "Alpha", group: "Bar" },
    { id: "2", name: "Beta", group: "Bühne" },
    { id: "3", name: "Zeta", group: "Bühne" },
  ]);
});

test("Szene: wählen, abwählen, unbekannte ablehnen", async () => {
  const s = await stage();
  try {
    let r = await s.post("/api/scene", { id: "s-saal" });
    assert.deepEqual(r.json.scene, { id: "s-saal", name: "Saallicht", group: "Bühne" });
    assert.equal(r.json.scenes.length, 3);
    r = await s.post("/api/scene", { id: "gibt-es-nicht" });
    assert.deepEqual([r.status, r.json.error], [400, "bad_scene"]);
    r = await s.post("/api/scene", { id: null });
    assert.equal(r.json.scene, null);
  } finally {
    s.close();
  }
});

test("Freigabe nach Signalverlust löst die Szene aus", async () => {
  const s = await stage();
  try {
    await s.post("/api/scene", { id: "s-saal" });
    s.run();
    assert.deepEqual(s.recalled, [], "solange der Stream läuft, passiert nichts");
    await s.loseSignal();
    assert.equal(s.stream.wanted, false);
    assert.deepEqual(s.recalled, ["s-saal"]);
    assert.deepEqual(s.engine.status().hue, { state: "idle", text: "Wartet auf sACN, Szene „Saallicht“ ausgelöst" });

    // Mit dem nächsten Stream verschwindet der Hinweis, die Szene kommt bei der nächsten Freigabe wieder.
    s.run();
    assert.match(s.engine.status().hue.text, /^Stream läuft/);
    await s.loseSignal();
    assert.deepEqual(s.recalled, ["s-saal", "s-saal"]);
  } finally {
    s.close();
  }
});

test("Ausgabe ausschalten löst die Szene aus", async () => {
  const s = await stage();
  try {
    await s.post("/api/scene", { id: "s-putz" });
    s.run();
    await s.post("/api/settings", { enabled: false });
    s.engine.tick();
    await sleep(30);
    assert.deepEqual(s.recalled, ["s-putz"]);
    assert.equal(s.engine.status().hue.text, "Ausgabe ist aus, Szene „Putzlicht“ ausgelöst");
  } finally {
    s.close();
  }
});

test("Ohne gewählte Szene bleibt es beim Freigeben", async () => {
  const s = await stage();
  try {
    s.run();
    await s.loseSignal();
    assert.deepEqual(s.recalled, []);
    assert.equal(s.engine.status().hue.text, "Wartet auf sACN, Lampen sind frei");
  } finally {
    s.close();
  }
});

test("Keine Szene, wenn der Stream nur neu aufgebaut wird oder der Patch leer ist", async () => {
  const s = await stage();
  try {
    await s.post("/api/scene", { id: "s-saal" });

    // Wechsel des Bereichs: Der Stream wird neu aufgebaut, niemand gibt die Lampen frei.
    s.run();
    await s.post("/api/area", { id: "bar" });
    await sleep(30);
    assert.deepEqual(s.recalled, []);
    await s.post("/api/area", { id: "buehne" });

    // Patch geleert, während der Stream läuft
    s.run();
    await s.post("/api/patch/clear", { scope: "all" });
    s.engine.tick();
    await sleep(30);
    assert.equal(s.stream.wanted, false);
    assert.deepEqual(s.recalled, []);

    // Bridge getrennt
    await s.post("/api/patch", { key: "lampe1", dim: { u: 1, a: 1 } });
    s.run();
    const r = await s.post("/api/bridge/unpair", {});
    s.engine.tick();
    await sleep(30);
    assert.deepEqual(s.recalled, []);
    assert.deepEqual([r.json.scene, r.json.scenes], [null, []]);
  } finally {
    s.close();
  }
});

test("Keine Szene, wenn der Stream die Lampen nie hatte", async () => {
  const s = await stage();
  try {
    await s.post("/api/scene", { id: "s-saal" });
    // Der Stream kommt nicht zustande und bleibt beim Aufbau hängen.
    s.stream.start = function () {
      this.wanted = true;
      this.state = "starting";
    };
    s.sacn.active = true;
    s.engine.tick();
    s.engine.tick();
    await s.loseSignal();
    assert.equal(s.stream.wanted, false);
    assert.deepEqual(s.recalled, []);
  } finally {
    s.close();
  }
});

test("Kommt das sACN vor dem Auslösen zurück, entfällt die Szene", async () => {
  const s = await stage();
  try {
    await s.post("/api/scene", { id: "s-saal" });
    s.engine.sceneDelayMs = 60;
    s.run();
    s.sacn.active = false;
    await sleep(5);
    s.engine.tick(); // gibt frei, die Szene wartet noch
    s.run(); // das Pult ist wieder da
    await sleep(120);
    assert.deepEqual(s.recalled, []);
  } finally {
    s.close();
  }
});

test("Lässt sich die Szene nicht auslösen, steht das im Status", async () => {
  const s = await stage({ fail: true });
  try {
    await s.post("/api/scene", { id: "s-saal" });
    s.run();
    await s.loseSignal();
    assert.deepEqual(s.engine.status().hue, {
      state: "error",
      text: "Szene „Saallicht“ ließ sich nicht auslösen: Die Bridge meldet einen Fehler: not found",
    });
    // Eine neue Wahl räumt die Meldung weg.
    await s.post("/api/scene", { id: "s-putz" });
    assert.equal(s.engine.status().hue.text, "Wartet auf sACN, Lampen sind frei");
  } finally {
    s.close();
  }
});

test("Szene ausprobieren: geht nur, wenn kein Stream läuft", async () => {
  const s = await stage();
  try {
    let r = await s.post("/api/scene/test", {});
    assert.deepEqual([r.status, r.json.message], [409, "Wähl zuerst eine Szene."]);
    await s.post("/api/scene", { id: "s-bar" });
    r = await s.post("/api/scene/test", {});
    assert.deepEqual([r.status, r.json], [200, { ok: true }]);
    assert.deepEqual(s.recalled, ["s-bar"]);
    s.run();
    r = await s.post("/api/scene/test", {});
    assert.equal(r.status, 409);
    assert.match(r.json.message, /Solange der Stream läuft/);
    assert.deepEqual(s.recalled, ["s-bar"]);
  } finally {
    s.close();
  }
});

test("Die Szene gehört zum Projekt und übersteht einen Neustart", async () => {
  const s = await stage();
  try {
    await s.post("/api/scene", { id: "s-saal" });
    // Ein neues Projekt nimmt die Szene mit, wie Bereich und Strobe.
    let r = await s.post("/api/project/create", { name: "Zweites" });
    assert.equal(r.json.scene.id, "s-saal");
    await s.post("/api/scene", { id: "s-bar" });
    r = await s.post("/api/project/select", { id: r.json.projects[0].id });
    assert.equal(r.json.scene.id, "s-saal");

    s.config.saveNow();
    const again = new Config(path.dirname(s.config.file)).load();
    assert.deepEqual(again.data.scene, { id: "s-saal", name: "Saallicht", group: "Bühne" });
    assert.equal(again.data.projects.find((p) => p.name === "Zweites").scene.id, "s-bar");
    assert.equal(again.data.scenes.length, 3);
  } finally {
    s.close();
  }
});
