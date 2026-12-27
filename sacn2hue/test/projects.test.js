"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Config, ProjectError } = require("../src/config");
const { serve, tempDir } = require("./helpers");
const A = { dim: { u: 1, a: 1 }, rgb: { u: 1, a: 2 }, shutter: null };
const B = { dim: null, rgb: { u: 2, a: 10 }, shutter: { u: 2, a: 13 } };

test("ein frischer Stand hat genau ein gewähltes Projekt", () => {
  const config = new Config(tempDir());
  assert.equal(config.data.projects.length, 1);
  assert.equal(config.data.projects[0].name, "Projekt 1");
  assert.equal(config.data.projectId, config.data.projects[0].id);
  assert.equal(config.data.patch, config.activeProject().patch);
});

test("ein Stand aus der Zeit vor den Projekten wird zu „Projekt 1“", () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, "sacn2hue.json"), JSON.stringify({
    bridge: { ip: "10.0.0.2" },
    areaId: "buehne",
    patch: { lampe1: A },
    settings: { mode: "always", strobe: { from: 128, to: 255, minHz: 2, maxHz: 8 } },
  }));
  const config = new Config(dir).load();
  assert.equal(config.data.projects.length, 1);
  const p = config.activeProject();
  assert.equal(p.name, "Projekt 1");
  assert.equal(p.areaId, "buehne");
  assert.deepEqual(p.patch, { lampe1: A });
  assert.deepEqual(p.strobe, { from: 128, to: 255, minHz: 2, maxHz: 8 });
  assert.deepEqual(config.data.patch, { lampe1: A }); // Arbeitsstand unverändert
  assert.equal(config.data.settings.mode, "always"); // gilt für alle Projekte
});

test("neues Projekt: leer oder als Kopie, jeweils unabhängig vom alten", () => {
  const config = new Config(tempDir());
  const first = config.activeProject();
  config.data.areaId = "buehne";
  config.data.patch.lampe1 = A;
  config.data.settings.strobe = { from: 100, to: 200, minHz: 1, maxHz: 5 };
  config.changed();

  const empty = config.createProject("Leer", false);
  assert.equal(config.data.projectId, empty.id);
  assert.deepEqual(config.data.patch, {});
  assert.equal(config.data.areaId, "buehne"); // Bereich bleibt, damit die Lampenliste da ist
  assert.deepEqual(config.data.settings.strobe, { from: 100, to: 200, minHz: 1, maxHz: 5 });
  config.data.settings.strobe.to = 150;
  config.data.patch.lampe2 = B;
  config.changed();

  config.selectProject(first.id);
  assert.deepEqual(config.data.patch, { lampe1: A });
  assert.equal(config.data.settings.strobe.to, 200); // im ersten Projekt nichts verstellt

  const copy = config.createProject("Kopie", true);
  assert.deepEqual(config.data.patch, { lampe1: A });
  config.data.patch.lampe1 = { ...B }; // in der Kopie umpatchen
  config.changed();
  config.selectProject(first.id);
  assert.deepEqual(config.data.patch, { lampe1: A }); // Original unberührt
  assert.equal(config.data.projects.length, 3);
  assert.equal(copy.name, "Kopie");
});

test("Wechsel nimmt Bereich, Patch und Strobe mit, auch wenn Werte ersetzt statt geändert wurden", () => {
  const config = new Config(tempDir());
  const one = config.activeProject();
  config.data.areaId = "buehne";
  config.data.patch = { lampe1: A }; // ganzes Objekt ersetzt
  config.data.settings.strobe = { from: 1, to: 2, minHz: 1, maxHz: 2 };
  config.changed();
  const two = config.createProject("Bar", false);
  config.data.areaId = "bar";
  config.data.patch.lampe9 = B;
  config.changed();

  config.selectProject(one.id);
  assert.equal(config.data.areaId, "buehne");
  assert.deepEqual(config.data.patch, { lampe1: A });
  assert.deepEqual(config.data.settings.strobe, { from: 1, to: 2, minHz: 1, maxHz: 2 });
  config.selectProject(two.id);
  assert.equal(config.data.areaId, "bar");
  assert.deepEqual(config.data.patch, { lampe9: B });
});

test("Namen: Pflicht, höchstens 60 Zeichen, nicht doppelt", () => {
  const config = new Config(tempDir());
  const first = config.activeProject();
  config.createProject("  Show   A ", false);
  assert.equal(config.activeProject().name, "Show A"); // Leerzeichen bereinigt
  assert.throws(() => config.createProject("show a", false), (e) => e instanceof ProjectError && e.code === "name_taken");
  assert.throws(() => config.createProject("   ", false), (e) => e.code === "bad_name");
  assert.throws(() => config.createProject("x".repeat(61), false), (e) => e.code === "bad_name");
  assert.throws(() => config.renameProject(first.id, "Show A"), (e) => e.code === "name_taken");
  config.renameProject(first.id, "Projekt 1"); // der eigene Name ist erlaubt
  config.renameProject(first.id, "Probe");
  assert.equal(first.name, "Probe");
  assert.throws(() => config.renameProject("gibt-es-nicht", "X"), (e) => e.code === "no_project");
  assert.equal(config.data.projects.length, 2); // gescheiterte Versuche legen nichts an
});

test("Löschen: nie das letzte, beim gewählten rückt der Nachbar nach", () => {
  const config = new Config(tempDir());
  const one = config.activeProject();
  assert.throws(() => config.deleteProject(one.id), (e) => e.code === "last_project");
  config.data.patch.lampe1 = A;
  config.changed();
  const two = config.createProject("Zwei", false);
  const three = config.createProject("Drei", false);

  config.deleteProject(two.id); // nicht gewählt: Auswahl bleibt
  assert.equal(config.data.projectId, three.id);
  config.deleteProject(three.id); // gewählt: Nachbar rückt nach
  assert.equal(config.data.projectId, one.id);
  assert.deepEqual(config.data.patch, { lampe1: A });
  assert.deepEqual(config.data.projects.map((p) => p.name), ["Projekt 1"]);
});

test("Projekte überstehen Speichern und Neustart", () => {
  const dir = tempDir();
  const config = new Config(dir).load();
  config.data.patch.lampe1 = A;
  config.changed();
  const two = config.createProject("Zweites", false);
  config.data.patch.lampe2 = B;
  config.data.areaId = "bar";
  config.saveNow();

  const again = new Config(dir).load();
  assert.deepEqual(again.data.projects.map((p) => p.name), ["Projekt 1", "Zweites"]);
  assert.equal(again.data.projectId, two.id);
  assert.deepEqual(again.data.patch, { lampe2: B });
  assert.equal(again.data.areaId, "bar");
  again.selectProject(again.data.projects[0].id);
  assert.deepEqual(again.data.patch, { lampe1: A });

  // Zeigt die gespeicherte Auswahl ins Leere, gilt das erste Projekt.
  const file = path.join(dir, "sacn2hue.json");
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  raw.projectId = "weg";
  fs.writeFileSync(file, JSON.stringify(raw));
  assert.equal(new Config(dir).load().data.projectId, raw.projects[0].id);
});

// ------------------------------------------------------------ Schnittstelle

test("Schnittstelle: anlegen, patchen, wechseln, umbenennen, löschen", async () => {
  const { config, restarts: calls, post, close } = await serve();
  try {
    const firstId = config.data.projectId;
    await post("/api/patch", { key: "lampe1", dim: { u: 1, a: 1 } });

    let res = await post("/api/project/create", { name: "Show B", copy: false });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.projects.map((p) => p.name), ["Projekt 1", "Show B"]);
    assert.equal(res.json.projectId, res.json.projects[1].id);
    assert.deepEqual(res.json.patch, {});
    const secondId = res.json.projectId;

    await post("/api/area", { id: "bar" });
    await post("/api/patch", { key: "lampe9", rgb: { u: 3, a: 5 } });
    await post("/api/settings", { strobe: { from: 50, to: 60, minHz: 1, maxHz: 2 } });

    calls.length = 0;
    res = await post("/api/project/select", { id: firstId });
    assert.equal(res.json.areaId, "buehne");
    assert.deepEqual(res.json.patch, { lampe1: { dim: { u: 1, a: 1 }, rgb: null, shutter: null } });
    assert.equal(res.json.settings.strobe.from, 11);
    assert.deepEqual(calls, [true]); // anderer Bereich: Stream baut sich neu auf

    res = await post("/api/project/select", { id: secondId });
    assert.equal(res.json.areaId, "bar");
    assert.equal(res.json.settings.strobe.from, 50);
    assert.deepEqual(Object.keys(res.json.patch), ["lampe9"]);

    res = await post("/api/project/rename", { id: secondId, name: "Bar-Abend" });
    assert.equal(res.json.projects[1].name, "Bar-Abend");

    res = await post("/api/project/create", { name: "bar-abend" });
    assert.equal(res.status, 409);
    assert.match(res.json.message, /gibt es schon/);
    res = await post("/api/project/select", { id: "gibt-es-nicht" });
    assert.equal(res.status, 404);
    res = await post("/api/project/create", { name: "" });
    assert.equal(res.status, 409);

    res = await post("/api/project/delete", { id: secondId });
    assert.equal(res.json.projectId, firstId);
    assert.equal(res.json.areaId, "buehne");
    res = await post("/api/project/delete", { id: firstId });
    assert.equal(res.status, 409);
    assert.match(res.json.message, /letzte Projekt/);
  } finally {
    close();
  }
});

test("Schnittstelle: ein Projekt mit verschwundenem Bereich bekommt den ersten vorhandenen", async () => {
  const { config, post, close } = await serve();
  try {
    const firstId = config.data.projectId;
    await post("/api/project/create", { name: "Zweites" });
    config.data.projects[0].areaId = "abgebaut"; // Bereich wurde in der Hue-App gelöscht
    const res = await post("/api/project/select", { id: firstId });
    assert.equal(res.json.areaId, "buehne");
    assert.equal(config.data.projects[0].areaId, "buehne");
  } finally {
    close();
  }
});
