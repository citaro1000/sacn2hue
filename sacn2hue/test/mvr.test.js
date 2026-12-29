"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const zlib = require("node:zlib");
const path = require("node:path");
const Mvr = require("../public/mvr");
const { Config } = require("../src/config");
const { checkImport, checkFid, sequence, resolve, buildIndex, overview, applyImport, listFixtures, checkLayout, cleanTypes, listTypes, typeKey } = require("../src/mvr-import");
const { zip, gdtf, sampleMvr, stripType } = require("../tools/make-mvr");
const { serve } = require("./helpers");

const inflate = (data) => zlib.inflateRawSync(data);
const read = (bytes) => Mvr.readMvr(Mvr.fromBytes(bytes), { inflate });
const byId = (result) => new Map(result.fixtures.map((f) => [f.id, f]));

/** Liest die Beispieldatei und bringt sie in die gespeicherte Form. */
async function sampleImport(options) {
  const result = await read(sampleMvr(options));
  return checkImport({ file: "show.mvr", provider: result.provider, fixtures: result.fixtures });
}

// ------------------------------------------------------------------- ZIP

test("ZIP: liest gepackte und ungepackte Einträge", async () => {
  const text = "äöü ".repeat(500);
  const archive = zip([
    { name: "a.txt", data: text },
    { name: "ordner/b.bin", data: Buffer.from([1, 2, 3]), store: true },
  ]);
  const z = await Mvr.readZip(Mvr.fromBytes(archive), inflate);
  assert.deepEqual(z.names, ["a.txt", "ordner/b.bin"]);
  assert.equal(Buffer.from(await z.read("a.txt")).toString("utf8"), text);
  assert.deepEqual([...(await z.read("ordner/b.bin"))], [1, 2, 3]);
  await assert.rejects(z.read("fehlt"), { code: "no_entry" });
});

test("ZIP: liest nur Verzeichnis und angefragte Einträge", async () => {
  const archive = zip([{ name: "gross.bin", data: Buffer.alloc(200000, 7), store: true }, { name: "klein.txt", data: "x" }]);
  let bytesRead = 0;
  const source = {
    size: archive.length,
    read: async (start, end) => {
      bytesRead += end - start;
      return archive.subarray(start, end);
    },
  };
  const z = await Mvr.readZip(source, inflate);
  await z.read("klein.txt");
  // das Ende mit dem Verzeichnis und der kleine Eintrag, nicht die 200 000 Bytes davor
  assert.ok(bytesRead < 70000, `gelesen: ${bytesRead} Bytes`);
});

test("ZIP: lehnt ab, was kein Archiv ist", async () => {
  await assert.rejects(Mvr.readZip(Mvr.fromBytes(Buffer.from("kein zip")), inflate), { code: "not_zip" });
  await assert.rejects(Mvr.readZip(Mvr.fromBytes(Buffer.alloc(5000, 1)), inflate), { code: "not_zip" });
  // abgeschnittenes Archiv: das Verzeichnis zeigt hinter das Dateiende
  const cut = zip([{ name: "a", data: "hallo" }]).subarray(20);
  await assert.rejects(Mvr.readZip(Mvr.fromBytes(cut), inflate), { code: "not_zip" });
});

// ------------------------------------------------------------------- XML

test("XML: Elemente, Attribute, Text und Sonderzeichen", () => {
  const root = Mvr.parseXml(
    `<?xml version="1.0"?>\n<!-- Kommentar mit <spitzen> Klammern -->\n` +
      `<A x="1" y='zwei &amp; "drei"'><B/><C k="a>b">T&#228;xt &lt;1&gt;</C><D><![CDATA[roh & <so>]]></D></A>`
  );
  assert.equal(root.name, "A");
  assert.deepEqual(root.attrs, { x: "1", y: 'zwei & "drei"' });
  assert.deepEqual(root.children.map((c) => c.name), ["B", "C", "D"]);
  assert.equal(root.children[1].attrs.k, "a>b");
  assert.equal(root.children[1].text, "Täxt <1>");
  assert.equal(root.children[2].text, "roh & <so>");
});

test("XML: beschädigte Dateien werden abgelehnt", () => {
  for (const bad of ["", "nur Text", "<A><B></A>", "<A", "<A></A></B>", "<A><!-- offen</A>"]) {
    assert.throws(() => Mvr.parseXml(bad), { code: "bad_xml" }, JSON.stringify(bad));
  }
});

// ------------------------------------------------------------------ GDTF

function fixtureType(geometries, channels, modeAttrs = 'Name="M" Geometry="Base"') {
  const xml =
    `<GDTF><FixtureType Name="T"><Geometries>${geometries}</Geometries><DMXModes><DMXMode ${modeAttrs}><DMXChannels>` +
    channels
      .map(
        ([offset, geometry, attribute, brk]) =>
          `<DMXChannel${brk ? ` DMXBreak="${brk}"` : ""} Offset="${offset}" Geometry="${geometry}"><LogicalChannel Attribute="${attribute}"/></DMXChannel>`
      )
      .join("") +
    `</DMXChannels></DMXMode></DMXModes></FixtureType></GDTF>`;
  return Mvr.parseXml(xml).children[0];
}

const BASE = `<Geometry Name="Base"><Beam Name="Beam"/></Geometry>`;
const at = (rel, brk = 1) => ({ brk, rel });

test("Typ: Dimmer, RGB und Shutter eines einfachen Geräts", () => {
  const type = fixtureType(BASE, [
    ["1", "Beam", "Dimmer"],
    ["2", "Beam", "ColorAdd_R"],
    ["3", "Beam", "ColorAdd_G"],
    ["4", "Beam", "ColorAdd_B"],
    ["5", "Beam", "ColorAdd_W"],
    ["6", "Base", "Shutter1"],
    ["", "Base", "Zoom"],
  ]);
  assert.deepEqual(Mvr.modeLayout(type, "M"), { cells: [{ dim: at(1), rgb: at(2), shutter: at(6) }], split: false });
  assert.equal(Mvr.modeLayout(type, "gibt es nicht"), null);
  // Schreibweise des Modus darf abweichen
  assert.ok(Mvr.modeLayout(type, " m "));
});

test("Typ: RGB mit direkten Farbattributen, ohne Dimmer", () => {
  const type = fixtureType(BASE, [
    ["1", "Beam", "ColorRGB_Red"],
    ["2", "Beam", "ColorRGB_Green"],
    ["3", "Beam", "ColorRGB_Blue"],
  ]);
  assert.deepEqual(Mvr.modeLayout(type, "M").cells, [{ dim: null, rgb: at(1), shutter: null }]);
});

test("Typ: 16-Bit-RGB und vertauschte Farben gelten nicht als RGB am Stück", () => {
  const fine = fixtureType(BASE, [
    ["1", "Beam", "Dimmer"],
    ["2,3", "Beam", "ColorAdd_R"],
    ["4,5", "Beam", "ColorAdd_G"],
    ["6,7", "Beam", "ColorAdd_B"],
  ]);
  assert.deepEqual(Mvr.modeLayout(fine, "M"), { cells: [{ dim: at(1), rgb: null, shutter: null }], split: true });

  const swapped = fixtureType(BASE, [
    ["1", "Beam", "ColorAdd_G"],
    ["2", "Beam", "ColorAdd_R"],
    ["3", "Beam", "ColorAdd_B"],
  ]);
  assert.deepEqual(Mvr.modeLayout(swapped, "M"), { cells: [{ dim: null, rgb: null, shutter: null }], split: true });

  // 16-Bit-Dimmer: das grobe Byte zählt
  const dim16 = fixtureType(BASE, [["3,4", "Beam", "Dimmer"]]);
  assert.deepEqual(Mvr.modeLayout(dim16, "M").cells, [{ dim: at(3), rgb: null, shutter: null }]);
});

test("Typ: Pixel über Geometrie-Referenzen, Dimmer und Shutter gelten für alle", () => {
  const geometries =
    `<Geometry Name="Base">` +
    `<GeometryReference Name="P1" Geometry="Pixel"><Break DMXBreak="1" DMXOffset="3"/></GeometryReference>` +
    `<GeometryReference Name="P2" Geometry="Pixel"><Break DMXBreak="1" DMXOffset="6"/></GeometryReference>` +
    `<GeometryReference Name="P3" Geometry="Pixel"><Break DMXOffset="9"/></GeometryReference>` +
    `</Geometry><Geometry Name="Pixel"><Beam Name="Licht"/></Geometry>`;
  const type = fixtureType(geometries, [
    ["1", "Base", "Dimmer"],
    ["2", "Base", "Shutter1"],
    ["1", "Licht", "ColorAdd_R"],
    ["2", "Licht", "ColorAdd_G"],
    ["3", "Licht", "ColorAdd_B"],
  ]);
  assert.deepEqual(Mvr.modeLayout(type, "M"), {
    cells: [3, 6, 9].map((rel) => ({ dim: at(1), rgb: at(rel), shutter: at(2) })),
    split: false,
  });
});

test("Typ: Teile mit eigenem Dimmer, zweiter Break über die Referenz", () => {
  const geometries =
    `<Geometry Name="Base">` +
    `<GeometryReference Name="K1" Geometry="Kopf"><Break DMXBreak="2" DMXOffset="1"/></GeometryReference>` +
    `<GeometryReference Name="K2" Geometry="Kopf"><Break DMXBreak="2" DMXOffset="5"/></GeometryReference>` +
    `</Geometry><Geometry Name="Kopf"/>`;
  const type = fixtureType(geometries, [
    ["1", "Kopf", "Dimmer", "Overwrite"],
    ["2", "Kopf", "ColorAdd_R", "Overwrite"],
    ["3", "Kopf", "ColorAdd_G", "Overwrite"],
    ["4", "Kopf", "ColorAdd_B", "Overwrite"],
  ]);
  assert.deepEqual(Mvr.modeLayout(type, "M").cells, [
    { dim: at(1, 2), rgb: at(2, 2), shutter: null },
    { dim: at(5, 2), rgb: at(6, 2), shutter: null },
  ]);
});

test("Typ: mehrere Dimmer ohne Farbe sind einzelne Teile", () => {
  const geometries =
    `<Geometry Name="Base">` +
    [1, 2, 3, 4].map((n) => `<GeometryReference Name="L${n}" Geometry="Lampe"><Break DMXOffset="${n}"/></GeometryReference>`).join("") +
    `</Geometry><Geometry Name="Lampe"/>`;
  const type = fixtureType(geometries, [["1", "Lampe", "Dimmer"]]);
  assert.deepEqual(Mvr.modeLayout(type, "M").cells.map((c) => c.dim.rel), [1, 2, 3, 4]);
});

test("Typ: Attribute mit ähnlichen Namen zählen nicht", () => {
  // so schreibt ein Planungsprogramm seine Typen: Dimmer1, Dimmer2, ...
  const type = fixtureType(BASE, [["1", "Base", "Dimmer1"], ["2", "Base", "Dimmer2"], ["3", "Base", "ColorSub_C"]]);
  assert.deepEqual(Mvr.modeLayout(type, "M"), { cells: [], split: false });
});

// ------------------------------------------------------------------- MVR

test("MVR: Adressen absolut und als Universum.Kanal", () => {
  assert.equal(Mvr.absoluteAddress("513"), 513);
  assert.equal(Mvr.absoluteAddress("2.1"), 513);
  assert.equal(Mvr.absoluteAddress("3.101"), 1125);
  assert.equal(Mvr.absoluteAddress("0"), 0);
  assert.equal(Mvr.absoluteAddress(""), 0);
  assert.equal(Mvr.absoluteAddress("1.513"), 0);
});

test("MVR: liest Fixtures, Typen und Adressen der Beispieldatei", async () => {
  const result = await read(sampleMvr({ lamps: 3, pixels: 4 }));
  const f = byId(result);
  assert.equal(result.provider, "sacn2hue Beispiel 1");
  assert.equal(result.multipatch, 1);
  assert.equal(result.fixtures.length, 10);

  // Hue-Lampen ab 2.001, je fünf Kanäle
  assert.deepEqual(f.get("1"), { id: "1", name: "Hue 1", type: "Generic Dimmer RGB Shutter", mode: "5 Kanal", address: 513, cells: [[513, 514, 517]], note: "" });
  assert.deepEqual(f.get("3").cells, [[523, 524, 527]]);

  // LED-Leiste in einer Gruppe verschachtelt, Adresse als "3.101"
  const strip = f.get("21");
  assert.equal(strip.address, 1125);
  assert.deepEqual(strip.cells, [[1125, 1127, 1126], [1125, 1130, 1126], [1125, 1133, 1126], [1125, 1136, 1126]]);

  assert.deepEqual(f.get("31").cells, [[1, 0, 0]]);
  assert.deepEqual([f.get("41").note, f.get("41").cells], ["rgb_split", [[11, 0, 0]]]);
  assert.deepEqual([f.get("51").note, f.get("51").cells], ["no_channels", []]);
  assert.deepEqual([f.get("61").note, f.get("61").address], ["unpatched", 0]);
  assert.deepEqual([f.get("71").note, f.get("71").type], ["no_type", "Unbekannt@Typ"]);

  // Typangabe ohne Dateiendung, Sonderzeichen im Namen, RGB endet auf Kanal 512
  const rgb = f.get("81");
  assert.equal(rgb.name, "Hue RGB & <3 Kanal>");
  assert.equal(rgb.type, "Generic Dimmer RGB Shutter");
  assert.deepEqual(rgb.cells, [[0, 2046, 0]]);
});

test("MVR: Dateien ohne Szene oder mit kaputtem Typ", async () => {
  await assert.rejects(read(zip([{ name: "irgendwas.txt", data: "x" }])), { code: "no_scene" });
  await assert.rejects(read(zip([{ name: "GeneralSceneDescription.xml", data: "<Anders/>" }])), { code: "no_scene" });
  await assert.rejects(read(Buffer.from("<xml/>")), { code: "not_zip" });

  // Ein beschädigter Typ kostet nur seine Fixtures, nicht den ganzen Import.
  const scene =
    `<GeneralSceneDescription verMajor="1" verMinor="5"><Scene><Layers><Layer name="L"><ChildList>` +
    `<Fixture name="A" uuid="1"><GDTFSpec>kaputt.gdtf</GDTFSpec><GDTFMode>M</GDTFMode><Addresses><Address break="0">1</Address></Addresses><FixtureID>1</FixtureID></Fixture>` +
    `<Fixture name="B" uuid="2"><GDTFSpec>gut.gdtf</GDTFSpec><GDTFMode>Mode 1</GDTFMode><Addresses><Address break="0">9</Address></Addresses><FixtureID>0</FixtureID><FixtureIDNumeric>7</FixtureIDNumeric></Fixture>` +
    `<Fixture name="C" uuid="3"><GDTFSpec>gut.gdtf</GDTFSpec><GDTFMode>Fehlt</GDTFMode><Addresses><Address break="0">20</Address></Addresses><FixtureID>8</FixtureID></Fixture>` +
    `</ChildList></Layer></Layers></Scene></GeneralSceneDescription>`;
  const good = gdtf({
    manufacturer: "X",
    name: "Y",
    geometries: `<Geometry Name="Base"/>`,
    modes: [{ name: "Mode 1", geometry: "Base", channels: [{ offset: "1", geometry: "Base", attribute: "Dimmer" }] }],
  });
  const result = await read(
    zip([
      { name: "GeneralSceneDescription.xml", data: scene },
      { name: "kaputt.gdtf", data: "kein zip", store: true },
      { name: "gut.gdtf", data: good },
    ])
  );
  assert.deepEqual(result.fixtures.map((f) => [f.id, f.note, f.cells]), [
    ["1", "no_type", []],
    ["7", "", [[9, 0, 0]]],
    ["8", "no_mode", []],
  ]);
});

test("MVR: mehrere Startadressen gehören zu den Breaks des Typs", async () => {
  const type = gdtf({
    manufacturer: "X",
    name: "Zwei Breaks",
    geometries: `<Geometry Name="Base"/>`,
    modes: [
      {
        name: "M",
        geometry: "Base",
        channels: [
          { offset: "1", geometry: "Base", attribute: "Dimmer" },
          { offset: "1", geometry: "Base", attribute: "ColorAdd_R", brk: 2 },
          { offset: "2", geometry: "Base", attribute: "ColorAdd_G", brk: 2 },
          { offset: "3", geometry: "Base", attribute: "ColorAdd_B", brk: 2 },
        ],
      },
    ],
  });
  const scene =
    `<GeneralSceneDescription><Scene><Layers><Layer><ChildList><Fixture name="A" uuid="1">` +
    `<GDTFSpec>t.gdtf</GDTFSpec><GDTFMode>M</GDTFMode><FixtureID>5</FixtureID>` +
    `<Addresses><Address break="0">10</Address><Address break="1">2.100</Address></Addresses>` +
    `</Fixture></ChildList></Layer></Layers></Scene></GeneralSceneDescription>`;
  const result = await read(zip([{ name: "GeneralSceneDescription.xml", data: scene }, { name: "t.gdtf", data: type }]));
  assert.deepEqual(result.fixtures[0].cells, [[10, 612, 0]]);
});

// ------------------------------------------------------- Abgleich im Gerät

test("Fixture-ID: Schreibweisen und Reihen", () => {
  assert.equal(checkFid(" 101 "), "101");
  assert.equal(checkFid("007"), "7");
  assert.equal(checkFid("21.03"), "21.3");
  assert.equal(checkFid("21,3"), "21.3"); // Ziffernblock mit Komma
  assert.equal(checkFid(""), null);
  assert.equal(checkFid("A-12"), "A-12");
  for (const bad of ["1 2", "21.", "1.2.3", ".5", "x".repeat(17), "1.12345"]) {
    assert.throws(() => checkFid(bad), { code: "bad_fid" }, bad);
  }
  assert.deepEqual(sequence("101", 3), ["101", "102", "103"]);
  assert.deepEqual(sequence("21.1", 3), ["21.1", "21.2", "21.3"]);
  assert.deepEqual(sequence("9", 2), ["9", "10"]);
  assert.throws(() => sequence("abc", 2), { code: "bad_fid" });
  assert.throws(() => sequence("", 2), { code: "bad_fid" });
});

test("Import: prüft, was die Oberfläche schickt", () => {
  const ok = { id: "1", name: "A", type: "T", mode: "M", address: 513, cells: [[513, 514, 0]], note: "" };
  const stored = checkImport({ file: " show.mvr ", provider: "grandMA3 2.2", fixtures: [ok, { ...ok, id: "007", cells: [], note: "erfunden" }] });
  assert.equal(stored.file, "show.mvr");
  assert.deepEqual(stored.fixtures[0], { id: "1", name: "A", type: "T", mode: "M", address: 513, cells: "513,514,0", note: "" });
  assert.deepEqual([stored.fixtures[1].id, stored.fixtures[1].cells, stored.fixtures[1].note], ["7", "", ""]);

  assert.throws(() => checkImport({}), { code: "bad_import" });
  assert.throws(() => checkImport({ fixtures: [] }), { code: "empty" });
  assert.throws(() => checkImport({ fixtures: [{ ...ok, cells: [[1, 2]] }] }), { code: "bad_import" });
  assert.throws(() => checkImport({ fixtures: [{ ...ok, cells: [[1, -2, 0]] }] }), { code: "bad_import" });
  assert.throws(() => checkImport({ fixtures: [{ ...ok, cells: "513" }] }), { code: "bad_import" });
  assert.throws(() => checkImport({ fixtures: new Array(5001).fill(ok) }), { code: "too_many" });
});

test("Abgleich: Fixture-ID findet Adressen, Probleme werden benannt", async () => {
  const index = buildIndex(await sampleImport());

  assert.deepEqual(resolve(index, undefined), { status: "none" });
  assert.deepEqual(resolve(index, "2"), {
    status: "ok",
    fixture: { id: "2", name: "Hue 2", type: "Generic Dimmer RGB Shutter", mode: "5 Kanal" },
    entry: { dim: { u: 2, a: 6 }, rgb: { u: 2, a: 7 }, shutter: { u: 2, a: 10 } },
    hint: "",
  });
  // Subfixture 3 der LED-Leiste: eigenes RGB, Dimmer und Shutter des Fixtures
  assert.deepEqual(resolve(index, "21.3").entry, { dim: { u: 3, a: 101 }, rgb: { u: 3, a: 109 }, shutter: { u: 3, a: 102 } });
  // ein einzelnes Gerät lässt sich auch als .1 ansprechen
  assert.equal(resolve(index, "2.1").status, "ok");
  // RGB bis Kanal 512
  assert.deepEqual(resolve(index, "81").entry, { dim: null, rgb: { u: 4, a: 510 }, shutter: null });

  const text = (fid) => resolve(index, fid).text;
  assert.equal(text("99"), "Im Export gibt es kein Fixture 99.");
  assert.equal(text("21"), "Fixture 21 hat 6 Subfixtures. Schreib 21.1 bis 21.6.");
  assert.equal(text("21.7"), "Fixture 21 hat nur 6 Subfixtures.");
  assert.equal(text("2.2"), "Fixture 2 hat keine Subfixtures.");
  assert.equal(text("51"), "Fixture 51 hat laut Datei weder Dimmer noch RGB. Unter „Fixture-Typen“ kannst du die Kanäle eintragen.");
  assert.equal(text("61"), "Fixture 61 hat im Export keine DMX-Adresse.");
  assert.equal(text("71"), "Zu Fixture 71 fehlt der Fixture-Typ in der Datei. Unter „Fixture-Typen“ kannst du die Kanäle eintragen.");

  // 16-Bit-RGB: der Dimmer kommt mit, dazu ein Hinweis
  const fine = resolve(index, "41");
  assert.deepEqual(fine.entry, { dim: { u: 1, a: 11 }, rgb: null, shutter: null });
  assert.match(fine.hint, /^Nur Dimmer: Rot, Grün und Blau/);
});

test("Abgleich: RGB über eine Universumsgrenze wird nicht übernommen", () => {
  const mvr = checkImport({
    fixtures: [
      { id: "1", name: "A", type: "T", mode: "M", cells: [[510, 511, 0]], note: "" },
      { id: "2", name: "B", type: "T", mode: "M", cells: [[0, 511, 0]], note: "" },
    ],
  });
  const index = buildIndex(mvr);
  const partly = resolve(index, "1");
  assert.deepEqual(partly.entry, { dim: { u: 1, a: 510 }, rgb: null, shutter: null });
  assert.match(partly.hint, /passt nicht in ein Universum/);
  assert.equal(resolve(index, "2").text, "Die Adresse von Fixture 2 passt nicht in ein Universum.");
});

test("Abgleich: Überblick und Übertragen in den Patch", async () => {
  const mvr = await sampleImport();
  const items = [{ key: "a" }, { key: "b" }, { key: "c" }, { key: "d" }];
  const fids = { a: "1", b: "21.2", c: "99" };
  const patch = { a: { dim: { u: 9, a: 9 }, rgb: null, shutter: null }, d: { dim: { u: 5, a: 5 }, rgb: null, shutter: null } };

  const before = overview(mvr, fids, items, patch);
  assert.deepEqual([before.count, before.usable, before.matched, before.open], [13, 10, 2, 2]);
  assert.deepEqual(Object.fromEntries(Object.entries(before.rows).map(([k, r]) => [k, r.status])), { a: "ok", b: "ok", c: "problem", d: "none" });

  assert.equal(applyImport(mvr, fids, items, patch), 2);
  assert.deepEqual(patch.a, { dim: { u: 2, a: 1 }, rgb: { u: 2, a: 2 }, shutter: { u: 2, a: 5 } });
  assert.deepEqual(patch.b, { dim: { u: 3, a: 101 }, rgb: { u: 3, a: 106 }, shutter: { u: 3, a: 102 } });
  assert.deepEqual(patch.d, { dim: { u: 5, a: 5 }, rgb: null, shutter: null }, "ohne Fixture-ID bleibt der Patch stehen");
  assert.equal(patch.c, undefined);

  const after = overview(mvr, fids, items, patch);
  assert.deepEqual([after.matched, after.open, after.rows.a.applied], [2, 0, true]);
  assert.equal(applyImport(mvr, fids, items, patch), 0, "zweites Übertragen ändert nichts");

  const listed = listFixtures(mvr);
  assert.deepEqual(listed.find((f) => f.id === "21"), {
    id: "21", name: "LED Leiste Bühne", type: "Generic LED Leiste", mode: "6 Pixel", address: { u: 3, a: 101 }, parts: 6, note: "",
  });
  assert.equal(listed.find((f) => f.id === "61").note, "ohne Adresse");
});

// ---------------------------------------------------------- Schnittstelle

const wledApi = {
  probe: async (ip) => ({ ip, name: "Strip", count: 60, udpPort: 21324, version: "0.14", segments: [] }),
  discover: async () => [],
  getPresets: async () => [],
};

test("Schnittstelle: laden, Fixture-IDs vergeben, übertragen, entfernen", async () => {
  const s = await serve({ wledApi });
  try {
    const result = await read(sampleMvr());
    assert.equal((await s.post("/api/mvr/apply", {})).json.error, "no_import");

    let r = await s.post("/api/mvr/load", { file: "show.mvr", provider: result.provider, fixtures: result.fixtures });
    assert.equal(r.status, 200);
    assert.deepEqual([r.json.mvr.file, r.json.mvr.count, r.json.mvr.matched], ["show.mvr", 13, 0]);
    assert.deepEqual(r.json.mvr.rows.lampe1, { status: "none" });

    // Hue-Lampe über Fixture 2
    r = await s.post("/api/mvr/id", { key: "lampe1", fid: "02" });
    assert.equal(r.json.fids.lampe1, "2");
    assert.deepEqual([r.json.mvr.rows.lampe1.status, r.json.mvr.rows.lampe1.applied, r.json.mvr.open], ["ok", false, 1]);
    assert.equal((await s.post("/api/mvr/id", { key: "lampe1", fid: "zwei drei" })).json.error, "bad_fid");
    assert.equal((await s.post("/api/mvr/id", { key: "gibtsnicht", fid: "1" })).json.error, "bad_key");

    // WLED-Strip in sechs Gruppen, Subfixtures 21.1 bis 21.6
    r = await s.post("/api/wled/add", { ip: "10.0.0.60" });
    const device = r.json.wled[0];
    await s.post("/api/wled/update", { id: device.id, grouping: { mode: "size", size: 10 } });
    r = await s.post("/api/mvr/ids", { scope: `wled:${device.id}`, start: "21.1" });
    assert.deepEqual(Object.values(r.json.fids), ["2", "21.1", "21.2", "21.3", "21.4", "21.5", "21.6"]);
    assert.deepEqual([r.json.mvr.matched, r.json.mvr.open], [7, 7]);
    assert.equal((await s.post("/api/mvr/ids", { scope: "all", start: "x" })).json.error, "bad_fid");

    // nur die Hue-Lampen übertragen, dann den Rest
    r = await s.post("/api/mvr/apply", { scope: "hue" });
    assert.equal(r.json.changed, 1);
    assert.deepEqual(r.json.patch.lampe1, { dim: { u: 2, a: 6 }, rgb: { u: 2, a: 7 }, shutter: { u: 2, a: 10 } });
    assert.equal(r.json.mvr.open, 6);
    r = await s.post("/api/mvr/apply", {});
    assert.equal(r.json.changed, 6);
    assert.deepEqual(r.json.patch[`wled:${device.id}:5`], { dim: { u: 3, a: 101 }, rgb: { u: 3, a: 118 }, shutter: { u: 3, a: 102 } });
    assert.equal(r.json.mvr.open, 0);
    assert.deepEqual(s.sacn.universes, [2, 3], "die neuen Universen werden empfangen");

    // Liste zum Nachschlagen
    assert.equal((await s.get("/api/mvr/fixtures")).json.fixtures.length, 13);

    // Von Hand geänderte Adresse fällt als Abweichung auf
    r = await s.post("/api/patch", { key: "lampe1", dim: { u: 1, a: 1 } });
    assert.deepEqual([r.json.mvr.rows.lampe1.applied, r.json.mvr.open], [false, 1]);

    // IDs einer Liste leeren, Import entfernen: Patch und übrige IDs bleiben
    r = await s.post("/api/mvr/ids", { scope: `wled:${device.id}` });
    assert.deepEqual(r.json.fids, { lampe1: "2" });
    r = await s.post("/api/mvr/remove", {});
    assert.equal(r.json.mvr, null);
    assert.deepEqual(r.json.fids, { lampe1: "2" });
    assert.ok(r.json.patch[`wled:${device.id}:0`]);
    r = await s.post("/api/mvr/id", { key: "lampe1", fid: "" });
    assert.deepEqual(r.json.fids, {});
  } finally {
    s.close();
  }
});

test("Schnittstelle: große Importe passen, kaputte werden abgelehnt", async () => {
  const s = await serve();
  try {
    const fixtures = [];
    for (let i = 1; i <= 3000; i++) {
      fixtures.push({ id: String(i), name: `Scheinwerfer Nummer ${i}`, type: "Hersteller Typ mit langem Namen", mode: "Standard 16 Bit", address: i, cells: [[i, i + 1, i + 4]], note: "" });
    }
    assert.ok(JSON.stringify({ fixtures }).length > 300000, "größer als die übliche Grenze für Anfragen");
    let r = await s.post("/api/mvr/load", { file: "gross.mvr", fixtures });
    assert.equal(r.status, 200);
    assert.equal(r.json.mvr.count, 3000);

    r = await s.post("/api/mvr/load", { fixtures: [{ id: "1", cells: "kaputt" }] });
    assert.deepEqual([r.status, r.json.error], [400, "bad_import"]);
    r = await s.post("/api/mvr/load", { fixtures: [] });
    assert.deepEqual([r.status, r.json.error], [400, "empty"]);
    assert.equal((await s.post("/api/mvr/apply", {})).json.mvr.count, 3000, "der alte Import bleibt");
  } finally {
    s.close();
  }
});

test("Projekte: Fixture-IDs und Import gehören zum Projekt und überstehen einen Neustart", async () => {
  const s = await serve();
  try {
    const result = await read(sampleMvr());
    await s.post("/api/mvr/load", { file: "show.mvr", fixtures: result.fixtures });
    await s.post("/api/mvr/id", { key: "lampe1", fid: "3" });

    // neues leeres Projekt: keine IDs, kein Import
    let r = await s.post("/api/project/create", { name: "Leer" });
    assert.deepEqual([r.json.fids, r.json.mvr], [{}, null]);
    // zurück: beides wieder da
    const first = r.json.projects[0].id;
    r = await s.post("/api/project/select", { id: first });
    assert.deepEqual([r.json.fids, r.json.mvr.file, r.json.mvr.rows.lampe1.status], [{ lampe1: "3" }, "show.mvr", "ok"]);
    // Kopie nimmt beides mit, unabhängig vom Original
    r = await s.post("/api/project/create", { name: "Kopie", copy: true });
    assert.deepEqual([r.json.fids, r.json.mvr.file], [{ lampe1: "3" }, "show.mvr"]);
    await s.post("/api/mvr/id", { key: "lampe1", fid: "4" });
    r = await s.post("/api/project/select", { id: first });
    assert.equal(r.json.fids.lampe1, "3");

    // gespeichert und wieder geladen
    s.config.saveNow();
    const again = new Config(path.dirname(s.config.file)).load();
    assert.deepEqual(again.data.fids, { lampe1: "3" });
    assert.equal(again.data.mvr.fixtures.length, 13);
    assert.equal(again.data.projects.find((p) => p.name === "Kopie").fids.lampe1, "4");
    assert.equal(again.data.projects.find((p) => p.name === "Leer").mvr, null);
  } finally {
    s.close();
  }
});

test("Einstellungen: unbrauchbar gespeicherte Importe werden verworfen", () => {
  const { tempDir } = require("./helpers");
  const fs = require("node:fs");
  const dir = tempDir();
  fs.writeFileSync(
    path.join(dir, "sacn2hue.json"),
    JSON.stringify({ projects: [{ id: "p1", name: "Alt", patch: {}, mvr: { fixtures: "kaputt" }, fids: "kaputt" }], projectId: "p1" })
  );
  const config = new Config(dir).load();
  assert.deepEqual([config.data.mvr, config.data.fids], [null, {}]);
});

test("Beispieldatei: der Streifentyp folgt der gewünschten Pixelzahl", async () => {
  const result = await read(sampleMvr({ lamps: 0, pixels: 170 }));
  const strip = byId(result).get("21");
  assert.equal(strip.cells.length, 170);
  assert.deepEqual(strip.cells[169], [1125, 1125 + 2 + 169 * 3, 1126]);
  assert.equal(stripType(170).modes[0].name, "170 Pixel");
});

// ------------------------------------------- Dateien ohne brauchbare Typen

/**
 * Eine Datei, wie ein Planungsprogramm sie schreibt: Jeder Fixture-Typ kennt
 * nur einen Dimmer, kein Fixture hat eine Fixture-ID, das Programm steht
 * unter UserData. Mit ids: true tragen die Fixtures Nummern ab 401.
 */
function plannerMvr({ ids = false } = {}) {
  const stub = (name, modes) =>
    gdtf({
      manufacturer: "Litecraft",
      name,
      geometries: `<Geometry Name="Base"><Axis Name="Base2"/></Geometry>`,
      modes: modes.map((mode) => ({ name: mode, geometry: "Base", channels: [{ offset: "1", geometry: "Base", attribute: "Dimmer" }] })),
    });
  const fixture = (n, name, spec, mode, address) =>
    `<Fixture name="${name}" uuid="${n}"><GDTFSpec>${spec}</GDTFSpec><GDTFMode>${mode}</GDTFMode>` +
    `<Addresses><Address break="0">${address}</Address></Addresses><FixtureID>${ids ? 400 + n : 0}</FixtureID><UnitNumber>0</UnitNumber><CustomId>0</CustomId></Fixture>`;
  const scene =
    `\ufeff<?xml version="1.0" encoding="utf-8"?>\n<GeneralSceneDescription verMajor="1" verMinor="4">` +
    `<UserData> <Data provider="Depence" ver="4.0"> </Data></UserData><Scene><Layers><Layer name="House"><ChildList>` +
    fixture(1, "LED Par 64 AT3", "Litecraft@LED Par 64 AT3.gdtf", "Mode 4", 1242) +
    fixture(2, "LED Par 64 AT3", "Litecraft@LED Par 64 AT3.gdtf", "Mode 4", 1249) +
    fixture(3, "WashX.21", "Litecraft@WashX.21.gdtf", "6ch", 881) +
    `</ChildList></Layer></Layers></Scene></GeneralSceneDescription>`;
  return zip([
    { name: "GeneralSceneDescription.xml", data: scene },
    { name: "Litecraft@LED Par 64 AT3.gdtf", data: stub("LED Par 64 AT3", ["Mode 1", "Mode 4"]) },
    { name: "Litecraft@WashX.21.gdtf", data: stub("WashX.21", ["6ch"]) },
  ]);
}

test("Datei eines Planungsprogramms: Herkunft, keine Fixture-IDs, Typen nur mit Dimmer", async () => {
  const result = await read(plannerMvr());
  assert.equal(result.provider, "Depence 4.0");
  assert.deepEqual(result.fixtures.map((f) => [f.id, f.type, f.mode, f.address, f.cells, f.note]), [
    ["", "Litecraft LED Par 64 AT3", "Mode 4", 1242, [[1242, 0, 0]], ""],
    ["", "Litecraft LED Par 64 AT3", "Mode 4", 1249, [[1249, 0, 0]], ""],
    ["", "Litecraft WashX.21", "6ch", 881, [[881, 0, 0]], ""],
  ]);
  const mvr = checkImport({ file: "haus.mvr", provider: result.provider, fixtures: result.fixtures });
  const o = overview(mvr, { a: "401" }, [{ key: "a" }], {});
  assert.deepEqual([o.provider, o.count, o.ids, o.matched], ["Depence 4.0", 3, 0, 0]);
  assert.equal(o.rows.a.text, "Im Export gibt es kein Fixture 401.");
  assert.deepEqual(o.types, [
    { type: "Litecraft LED Par 64 AT3", mode: "Mode 4", count: 2, file: { dim: 1, rgb: 0, shutter: 0 }, parts: 1, manual: null },
    { type: "Litecraft WashX.21", mode: "6ch", count: 1, file: { dim: 1, rgb: 0, shutter: 0 }, parts: 1, manual: null },
  ]);
});

test("Fixture-Typen: Kanäle von Hand gehen der Datei vor", async () => {
  const result = await read(plannerMvr({ ids: true }));
  const mvr = checkImport({ file: "haus.mvr", fixtures: result.fixtures });
  const index = buildIndex(mvr);

  // Laut Datei nur ein Dimmer: Der Hinweis sagt, wo sich das ändern lässt.
  const plain = resolve(index, "401");
  assert.deepEqual(plain.entry, { dim: { u: 3, a: 218 }, rgb: null, shutter: null });
  assert.equal(plain.hint, "Nur Dimmer: Der Fixture-Typ in der Datei nennt keine Farbkanäle. Unter „Fixture-Typen“ kannst du die Kanäle eintragen.");

  // Von Hand: Dimmer auf Kanal 1, RGB ab Kanal 2, Shutter auf Kanal 5
  const types = { [typeKey("Litecraft LED Par 64 AT3", "Mode 4")]: { dim: 1, rgb: 2, shutter: 5 } };
  const first = resolve(index, "401", types);
  assert.deepEqual(first.entry, { dim: { u: 3, a: 218 }, rgb: { u: 3, a: 219 }, shutter: { u: 3, a: 222 } });
  assert.equal(first.hint, "");
  assert.deepEqual(resolve(index, "402", types).entry.rgb, { u: 3, a: 226 }, "gilt für alle Fixtures des Typs");
  assert.equal(resolve(index, "403", types).entry.rgb, null, "ein anderer Typ bleibt, wie er ist");

  // nur RGB, ohne Dimmer
  assert.deepEqual(resolve(index, "403", { [typeKey("Litecraft WashX.21", "6ch")]: { dim: 0, rgb: 3, shutter: 0 } }).entry, {
    dim: null, rgb: { u: 2, a: 371 }, shutter: null,
  });

  const listed = listTypes(mvr, types);
  assert.deepEqual(listed[0].manual, { dim: 1, rgb: 2, shutter: 5 });
  assert.deepEqual(listed[0].file, { dim: 1, rgb: 0, shutter: 0 });

  // Übertragen nimmt die Kanäle von Hand
  const patch = {};
  assert.equal(applyImport(mvr, { a: "401" }, [{ key: "a" }], patch, types), 1);
  assert.deepEqual(patch.a.rgb, { u: 3, a: 219 });
});

test("Fixture-Typen: von Hand geht auch, wo die Datei nichts Brauchbares hat", async () => {
  const index = buildIndex(await sampleImport());
  // LED-Leiste mit Subfixtures als ein Gerät, Spiegelkopf ohne Farbe, Typ ohne Datei, 16-Bit-RGB
  assert.deepEqual(resolve(index, "21", { [typeKey("Generic LED Leiste", "6 Pixel")]: { dim: 1, rgb: 3, shutter: 2 } }).entry, {
    dim: { u: 3, a: 101 }, rgb: { u: 3, a: 103 }, shutter: { u: 3, a: 102 },
  });
  assert.deepEqual(resolve(index, "51", { [typeKey("Generic Spiegelkopf", "Mode 1")]: { dim: 6, rgb: 0, shutter: 0 } }).entry.dim, { u: 1, a: 26 });
  assert.deepEqual(resolve(index, "71", { [typeKey("Unbekannt@Typ", "Mode 1")]: { dim: 0, rgb: 1, shutter: 0 } }).entry.rgb, { u: 1, a: 41 });
  const fine = resolve(index, "41", { [typeKey("Generic RGB 16 Bit", "7 Kanal")]: { dim: 1, rgb: 2, shutter: 0 } });
  assert.deepEqual([fine.entry.rgb, fine.hint], [{ u: 1, a: 12 }, ""]);
  // Ohne Adresse hilft auch der Eintrag von Hand nicht.
  assert.equal(resolve(index, "61", { [typeKey("Generic Dimmer RGB Shutter", "5 Kanal")]: { dim: 1, rgb: 2, shutter: 5 } }).text, "Fixture 61 hat im Export keine DMX-Adresse.");
});

test("Fixture-Typen: Eingaben prüfen, Gespeichertes aufräumen", () => {
  assert.deepEqual(checkLayout({ dim: 1, rgb: "2", shutter: null }), { dim: 1, rgb: 2, shutter: 0 });
  assert.equal(checkLayout({ dim: "", rgb: null }), null, "nichts eingetragen");
  for (const bad of [{ dim: 0.5 }, { rgb: 511 }, { shutter: 513 }, { dim: -1 }, { rgb: "x" }]) {
    assert.throws(() => checkLayout(bad), { code: "bad_layout" }, JSON.stringify(bad));
  }
  assert.deepEqual(cleanTypes({ "A\nM": { dim: 1, rgb: 2, shutter: 0 }, kaputt: { dim: 1 }, "B\nM": { dim: 999 }, "C\nM": {} }), {
    "A\nM": { dim: 1, rgb: 2, shutter: 0 },
  });
  assert.deepEqual(cleanTypes("unsinn"), {});
});

test("Schnittstelle: Fixture-Typen von Hand, für alle Projekte und über einen Neustart", async () => {
  const s = await serve();
  try {
    const result = await read(plannerMvr({ ids: true }));
    await s.post("/api/mvr/load", { file: "haus.mvr", provider: result.provider, fixtures: result.fixtures });
    let r = await s.post("/api/mvr/id", { key: "lampe1", fid: "401" });
    assert.deepEqual([r.json.mvr.provider, r.json.mvr.ids], ["Depence 4.0", 3]);
    assert.equal(r.json.mvr.rows.lampe1.entry.rgb, null);

    const par = { type: "Litecraft LED Par 64 AT3", mode: "Mode 4" };
    r = await s.post("/api/mvr/type", { ...par, dim: 1, rgb: 2, shutter: 5 });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.mvr.types[0].manual, { dim: 1, rgb: 2, shutter: 5 });
    assert.deepEqual(r.json.mvr.rows.lampe1.entry, { dim: { u: 3, a: 218 }, rgb: { u: 3, a: 219 }, shutter: { u: 3, a: 222 } });
    r = await s.post("/api/mvr/apply", {});
    assert.deepEqual(r.json.patch.lampe1.rgb, { u: 3, a: 219 });

    assert.equal((await s.post("/api/mvr/type", { ...par, rgb: 600 })).json.error, "bad_layout");
    assert.equal((await s.post("/api/mvr/type", { type: "Gibt es nicht", mode: "X", dim: 1 })).json.error, "bad_type");

    // gilt auch in einem anderen Projekt mit derselben Datei
    r = await s.post("/api/project/create", { name: "Zweites", copy: true });
    assert.deepEqual(r.json.mvr.types[0].manual, { dim: 1, rgb: 2, shutter: 5 });

    s.config.saveNow();
    const again = new Config(path.dirname(s.config.file)).load();
    assert.deepEqual(again.data.types, { "Litecraft LED Par 64 AT3\nMode 4": { dim: 1, rgb: 2, shutter: 5 } });

    // leer: wieder das, was die Datei sagt
    r = await s.post("/api/mvr/type", { ...par, dim: null, rgb: null, shutter: null });
    assert.equal(r.json.mvr.types[0].manual, null);
    assert.equal(r.json.mvr.rows.lampe1.entry.rgb, null);
  } finally {
    s.close();
  }
});

test("Schnittstelle: Eine Änderung am Fixture-Typ geht sofort in den Patch und zu den Lampen", async () => {
  // Fixture 401 beginnt auf 3.218: Dimmer voll, auf dem zweiten Kanal Rot voll
  const dmx = { 3: new Uint8Array(512) };
  dmx[3][217] = 255;
  dmx[3][218] = 255;
  const s = await serve({ dmx });
  try {
    s.config.data.areas[0].channels.push({ id: 1, key: "lampe2", name: "Spot 2" }, { id: 2, key: "lampe3", name: "Wash" }, { id: 3, key: "lampe4", name: "Frei" });
    s.engine.configChanged();
    const result = await read(plannerMvr({ ids: true }));
    await s.post("/api/mvr/load", { file: "haus.mvr", provider: result.provider, fixtures: result.fixtures });
    await s.post("/api/mvr/id", { key: "lampe1", fid: "401" });
    await s.post("/api/mvr/id", { key: "lampe3", fid: "403" });
    let r = await s.post("/api/mvr/apply", {});
    assert.deepEqual(r.json.patch.lampe1, { dim: { u: 3, a: 218 }, rgb: null, shutter: null });
    // Lampe 2 bekommt ihr Fixture erst jetzt und ist noch nicht übernommen.
    await s.post("/api/mvr/id", { key: "lampe2", fid: "402" });
    // Lampe 3 hat einen anderen Typ und einen Patch von Hand.
    await s.post("/api/patch", { key: "lampe3", dim: { u: 1, a: 7 } });
    const lamp1 = () => s.stream.frames.at(-1).find((c) => c.id === 0);

    s.engine.tick();
    assert.deepEqual(lamp1(), { id: 0, r: 65535, g: 65535, b: 65535 }, "nur Dimmer: weiß");

    const par = { type: "Litecraft LED Par 64 AT3", mode: "Mode 4" };
    r = await s.post("/api/mvr/type", { ...par, dim: 1, rgb: 2, shutter: 5 });
    assert.deepEqual(r.json.applied, { matched: 2, changed: 2, problems: 0 });
    assert.deepEqual(r.json.patch.lampe1, { dim: { u: 3, a: 218 }, rgb: { u: 3, a: 219 }, shutter: { u: 3, a: 222 } });
    assert.deepEqual(r.json.patch.lampe2, { dim: { u: 3, a: 225 }, rgb: { u: 3, a: 226 }, shutter: { u: 3, a: 229 } }, "auch das noch nicht übernommene Gerät");
    assert.deepEqual(r.json.patch.lampe3, { dim: { u: 1, a: 7 }, rgb: null, shutter: null }, "ein anderer Typ bleibt unberührt");
    assert.equal(r.json.patch.lampe4, undefined);
    assert.deepEqual([r.json.mvr.rows.lampe1.applied, r.json.mvr.rows.lampe2.applied, r.json.mvr.open], [true, true, 1]);

    // Bei der Lampe kommt jetzt die Farbe an.
    s.engine.tick();
    assert.deepEqual(lamp1(), { id: 0, r: 65535, g: 0, b: 0 });

    // Dasselbe noch einmal ändert nichts.
    r = await s.post("/api/mvr/type", { ...par, dim: 1, rgb: 2, shutter: 5 });
    assert.deepEqual(r.json.applied, { matched: 2, changed: 0, problems: 0 });

    // Ein Patch von Hand bei einem Gerät dieses Typs weicht der neuen Belegung.
    await s.post("/api/patch", { key: "lampe1", rgb: null });
    r = await s.post("/api/mvr/type", { ...par, dim: 1, rgb: 3, shutter: 6 });
    assert.deepEqual(r.json.applied, { matched: 2, changed: 2, problems: 0 });
    assert.deepEqual(r.json.patch.lampe1, { dim: { u: 3, a: 218 }, rgb: { u: 3, a: 220 }, shutter: { u: 3, a: 223 } });

    // Ergibt die Belegung keine brauchbare Adresse, bleibt der Patch, wie er ist.
    r = await s.post("/api/mvr/type", { ...par, dim: null, rgb: 510, shutter: null });
    assert.deepEqual(r.json.applied, { matched: 2, changed: 0, problems: 2 });
    assert.deepEqual(r.json.patch.lampe1.rgb, { u: 3, a: 220 });
    assert.equal(r.json.mvr.rows.lampe1.status, "problem");

    // Reicht nur ein Teil über das Ende des Universums hinaus, fehlt dieser Teil.
    r = await s.post("/api/mvr/type", { ...par, dim: 1, rgb: 300, shutter: null });
    assert.deepEqual(r.json.applied, { matched: 2, changed: 2, problems: 0 });
    assert.deepEqual(r.json.patch.lampe1, { dim: { u: 3, a: 218 }, rgb: null, shutter: null });
    assert.match(r.json.mvr.rows.lampe1.hint, /passt nicht in ein Universum/);
    r = await s.post("/api/mvr/type", { ...par, dim: 1, rgb: 3, shutter: 6 });

    // Zurück zur Datei: wieder nur der Dimmer.
    r = await s.post("/api/mvr/type", { ...par, dim: null, rgb: null, shutter: null });
    assert.deepEqual(r.json.applied, { matched: 2, changed: 2, problems: 0 });
    assert.deepEqual(r.json.patch.lampe2, { dim: { u: 3, a: 225 }, rgb: null, shutter: null });
    s.engine.tick();
    assert.deepEqual(lamp1(), { id: 0, r: 65535, g: 65535, b: 65535 });

    // Ein Typ, dem kein Gerät zugeordnet ist: gespeichert, im Patch ändert sich nichts.
    await s.post("/api/mvr/id", { key: "lampe3", fid: "" });
    const before = JSON.stringify((await s.get("/api/state")).json.patch);
    r = await s.post("/api/mvr/type", { type: "Litecraft WashX.21", mode: "6ch", dim: 1, rgb: 2 });
    assert.deepEqual(r.json.applied, { matched: 0, changed: 0, problems: 0 });
    assert.equal(JSON.stringify(r.json.patch), before);

    // Abgelehnte Eingaben ändern weder Typ noch Patch.
    r = await s.post("/api/mvr/type", { ...par, rgb: 600 });
    assert.equal(r.json.error, "bad_layout");
    assert.equal(JSON.stringify((await s.get("/api/state")).json.patch), before);
  } finally {
    s.close();
  }
});
