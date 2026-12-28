#!/usr/bin/env node
"use strict";
// Schreibt eine MVR-Datei zum Ausprobieren des Imports, ohne grandMA3.
// Sie ist so aufgebaut, wie die MVR-Spezifikation (DIN SPEC 15801) und GDTF
// (DIN SPEC 15800) es beschreiben; aus einem Pult stammt sie nicht.
//
//   node tools/make-mvr.js [--out beispiel.mvr] [--lamps 6] [--pixels 6]
//
// Enthalten sind:
//   Fixture 1 bis n      Hue-Lampen, Typ „Dimmer RGB Shutter“, ab 2.001
//   Fixture 21           LED-Leiste mit Pixeln (21.1, 21.2, ...), ab 3.101
//   Fixture 31, 41, ...  Sonderfälle: nur Dimmer, 16-Bit-RGB, ohne Farbe,
//                        ohne Adresse, ohne Typ-Datei

const fs = require("fs");
const zlib = require("zlib");

// --------------------------------------------------------------------- ZIP

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Packt Dateien in ein ZIP-Archiv.
 * @param {Array<{name:string, data:Buffer|string, store?:boolean}>} files
 */
function zip(files) {
  const parts = [];
  const directory = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name, "utf8");
    const data = Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data, "utf8");
    const packed = file.store ? data : zlib.deflateRawSync(data);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4); // nötige Version
    head.writeUInt16LE(0x0800, 6); // Namen in UTF-8
    head.writeUInt16LE(file.store ? 0 : 8, 8);
    head.writeUInt32LE(0x00210000, 10); // Zeit und Datum: 1.1.1980
    head.writeUInt32LE(crc32(data), 14);
    head.writeUInt32LE(packed.length, 18);
    head.writeUInt32LE(data.length, 22);
    head.writeUInt16LE(name.length, 26);
    parts.push(head, name, packed);

    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    head.copy(entry, 6, 4, 30); // Version, Flags, Verfahren, Zeit, CRC, Größen, Namenslänge
    entry.writeUInt32LE(offset, 42);
    directory.push(entry, name);
    offset += 30 + name.length + packed.length;
  }
  const dir = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, dir, end]);
}

// -------------------------------------------------------------------- GDTF

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

function channel({ offset, geometry, attribute, brk }) {
  return (
    `        <DMXChannel DMXBreak="${brk || 1}" Offset="${offset}" Highlight="None" Geometry="${esc(geometry)}">\n` +
    `          <LogicalChannel Attribute="${attribute}" Snap="No" Master="None" MibFade="0" DMXChangeTimeLimit="0">\n` +
    `            <ChannelFunction Name="${attribute} 1" Attribute="${attribute}" DMXFrom="0/1" Default="0/1" PhysicalFrom="0" PhysicalTo="1"/>\n` +
    `          </LogicalChannel>\n` +
    `        </DMXChannel>\n`
  );
}

/**
 * Baut eine GDTF-Datei.
 * @param {object} type { manufacturer, name, geometries (XML), modes: [{ name, geometry, channels }] }
 */
function gdtf(type) {
  const modes = type.modes
    .map(
      (m) =>
        `    <DMXMode Name="${esc(m.name)}" Geometry="${esc(m.geometry)}">\n      <DMXChannels>\n` +
        m.channels.map(channel).join("") +
        `      </DMXChannels>\n      <Relations/>\n      <FTMacros/>\n    </DMXMode>\n`
    )
    .join("");
  const xml =
    `<?xml version="1.0" encoding="UTF-8" standalone="no" ?>\n<GDTF DataVersion="1.2">\n` +
    `  <FixtureType Name="${esc(type.name)}" ShortName="${esc(type.name)}" LongName="${esc(type.name)}" ` +
    `Manufacturer="${esc(type.manufacturer)}" Description="Beispiel für sacn2hue" FixtureTypeID="00000000-0000-0000-0000-000000000000" RefFT="">\n` +
    `    <!-- Attribute, Räder und Modelle fehlen hier: sacn2hue liest nur Geometrien und Modi. -->\n` +
    `    <Geometries>\n${type.geometries}    </Geometries>\n    <DMXModes>\n${modes}    </DMXModes>\n` +
    `  </FixtureType>\n</GDTF>\n`;
  return zip([{ name: "description.xml", data: xml }]);
}

const SIMPLE_GEOMETRY =
  `      <Geometry Name="Base" Model="">\n        <Beam Name="Beam" Model="" LampType="LED"/>\n      </Geometry>\n`;

const TYPES = {
  hue: {
    file: "Generic@Dimmer RGB Shutter.gdtf",
    manufacturer: "Generic",
    name: "Dimmer RGB Shutter",
    geometries: SIMPLE_GEOMETRY,
    modes: [
      {
        name: "5 Kanal",
        geometry: "Base",
        channels: [
          { offset: "1", geometry: "Beam", attribute: "Dimmer" },
          { offset: "2", geometry: "Beam", attribute: "ColorAdd_R" },
          { offset: "3", geometry: "Beam", attribute: "ColorAdd_G" },
          { offset: "4", geometry: "Beam", attribute: "ColorAdd_B" },
          { offset: "5", geometry: "Beam", attribute: "Shutter1" },
        ],
      },
      {
        name: "3 Kanal",
        geometry: "Base",
        channels: [
          { offset: "1", geometry: "Beam", attribute: "ColorAdd_R" },
          { offset: "2", geometry: "Beam", attribute: "ColorAdd_G" },
          { offset: "3", geometry: "Beam", attribute: "ColorAdd_B" },
        ],
      },
    ],
  },
  dimmer: {
    file: "Generic@Dimmer.gdtf",
    manufacturer: "Generic",
    name: "Dimmer",
    geometries: SIMPLE_GEOMETRY,
    modes: [{ name: "Mode 1", geometry: "Base", channels: [{ offset: "1", geometry: "Beam", attribute: "Dimmer" }] }],
  },
  fine: {
    file: "Generic@RGB 16 Bit.gdtf",
    manufacturer: "Generic",
    name: "RGB 16 Bit",
    geometries: SIMPLE_GEOMETRY,
    modes: [
      {
        name: "7 Kanal",
        geometry: "Base",
        channels: [
          { offset: "1", geometry: "Beam", attribute: "Dimmer" },
          { offset: "2,3", geometry: "Beam", attribute: "ColorAdd_R" },
          { offset: "4,5", geometry: "Beam", attribute: "ColorAdd_G" },
          { offset: "6,7", geometry: "Beam", attribute: "ColorAdd_B" },
        ],
      },
    ],
  },
  mover: {
    file: "Generic@Spiegelkopf.gdtf",
    manufacturer: "Generic",
    name: "Spiegelkopf",
    geometries: SIMPLE_GEOMETRY,
    modes: [
      {
        name: "Mode 1",
        geometry: "Base",
        channels: [
          { offset: "1,2", geometry: "Beam", attribute: "Pan" },
          { offset: "3,4", geometry: "Beam", attribute: "Tilt" },
          { offset: "5", geometry: "Beam", attribute: "Color1" },
        ],
      },
    ],
  },
};

/** LED-Leiste: Dimmer und Shutter für alle, danach je Pixel drei Kanäle RGB. */
function stripType(pixels) {
  let references = "";
  for (let i = 0; i < pixels; i++) {
    references +=
      `        <GeometryReference Name="Pixel ${i + 1}" Geometry="Pixel" Model="">\n` +
      `          <Break DMXBreak="1" DMXOffset="${3 + i * 3}"/>\n        </GeometryReference>\n`;
  }
  return {
    file: "Generic@LED Leiste.gdtf",
    manufacturer: "Generic",
    name: "LED Leiste",
    geometries:
      `      <Geometry Name="Base" Model="">\n${references}      </Geometry>\n` +
      `      <Geometry Name="Pixel" Model="">\n        <Beam Name="Pixel Beam" Model="" LampType="LED"/>\n      </Geometry>\n`,
    modes: [
      {
        name: `${pixels} Pixel`,
        geometry: "Base",
        channels: [
          { offset: "1", geometry: "Base", attribute: "Dimmer" },
          { offset: "2", geometry: "Base", attribute: "Shutter1" },
          { offset: "1", geometry: "Pixel Beam", attribute: "ColorAdd_R" },
          { offset: "2", geometry: "Pixel Beam", attribute: "ColorAdd_G" },
          { offset: "3", geometry: "Pixel Beam", attribute: "ColorAdd_B" },
        ],
      },
    ],
  };
}

// --------------------------------------------------------------------- MVR

function uuid(n) {
  return `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
}

function fixtureXml({ n, name, id, spec, mode, address, multipatch }) {
  const addresses = address === undefined ? "<Addresses/>" : `<Addresses><Address break="0">${address}</Address></Addresses>`;
  return (
    `          <Fixture name="${esc(name)}" uuid="${uuid(n)}"${multipatch ? ` multipatch="${uuid(multipatch)}"` : ""}>\n` +
    `            <Matrix>{1,0,0}{0,1,0}{0,0,1}{0,0,0}</Matrix>\n` +
    `            <GDTFSpec>${esc(spec)}</GDTFSpec>\n            <GDTFMode>${esc(mode)}</GDTFMode>\n` +
    `            ${addresses}\n` +
    (multipatch ? "" : `            <FixtureID>${esc(id)}</FixtureID>\n            <FixtureIDNumeric>${Number(id) || 0}</FixtureIDNumeric>\n`) +
    `            <UnitNumber>0</UnitNumber>\n          </Fixture>\n`
  );
}

/**
 * Baut die Beispieldatei.
 * @param {{lamps?:number, pixels?:number}} [options]
 * @returns {Buffer}
 */
function sampleMvr({ lamps = 6, pixels = 6 } = {}) {
  const strip = stripType(pixels);
  const fixtures = [];
  let n = 1;
  for (let i = 0; i < lamps; i++) {
    // absolute Adresse: 513 ist 2.001
    fixtures.push({ n: n++, name: `Hue ${i + 1}`, id: String(i + 1), spec: TYPES.hue.file, mode: "5 Kanal", address: 513 + i * 5 });
  }
  const nested = fixtureXml({ n: n++, name: "LED Leiste Bühne", id: "21", spec: strip.file, mode: strip.modes[0].name, address: "3.101" });
  fixtures.push(
    { n: 9100, name: "Blinder", id: "31", spec: TYPES.dimmer.file, mode: "Mode 1", address: 1 },
    { n: 9101, name: "Blinder", spec: TYPES.dimmer.file, mode: "Mode 1", address: 2, multipatch: 9100 },
    { n: 9102, name: "Wash 16 Bit", id: "41", spec: TYPES.fine.file, mode: "7 Kanal", address: 11 },
    { n: 9103, name: "Spiegelkopf", id: "51", spec: TYPES.mover.file, mode: "Mode 1", address: 21 },
    { n: 9104, name: "Reserve", id: "61", spec: TYPES.hue.file, mode: "5 Kanal" },
    { n: 9105, name: "Fremdgerät", id: "71", spec: "Unbekannt@Typ.gdtf", mode: "Mode 1", address: 41 },
    { n: 9106, name: "Hue RGB & <3 Kanal>", id: "81", spec: TYPES.hue.file.replace(/\.gdtf$/, ""), mode: "3 Kanal", address: "4.510" }
  );
  const scene =
    `<?xml version="1.0" encoding="UTF-8" standalone="no" ?>\n` +
    `<GeneralSceneDescription verMajor="1" verMinor="6" provider="sacn2hue Beispiel" providerVersion="1">\n` +
    `  <UserData/>\n  <Scene>\n    <Layers>\n      <Layer name="Bühne" uuid="${uuid(900)}">\n        <ChildList>\n` +
    fixtures.map(fixtureXml).join("") +
    `          <GroupObject name="Truss" uuid="${uuid(901)}">\n            <ChildList>\n${nested}            </ChildList>\n          </GroupObject>\n` +
    `        </ChildList>\n      </Layer>\n    </Layers>\n    <AUXData/>\n  </Scene>\n</GeneralSceneDescription>\n`;

  return zip([
    { name: "GeneralSceneDescription.xml", data: scene },
    ...[TYPES.hue, TYPES.dimmer, TYPES.fine, TYPES.mover, strip].map((t) => ({ name: t.file, data: gdtf(t), store: true })),
  ]);
}

module.exports = { zip, gdtf, sampleMvr, TYPES, stripType };

if (require.main === module) {
  const args = process.argv.slice(2);
  const option = (name, fallback) => {
    const i = args.indexOf(name);
    return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
  };
  const out = option("--out", "beispiel.mvr");
  const lamps = Math.max(0, Math.min(200, Number(option("--lamps", 6)) || 0));
  const pixels = Math.max(1, Math.min(170, Number(option("--pixels", 6)) || 1));
  fs.writeFileSync(out, sampleMvr({ lamps, pixels }));
  console.log(`${out} geschrieben: Fixture 1 bis ${lamps} (Hue, ab 2.001), Fixture 21 mit ${pixels} Pixeln (ab 3.101), dazu Sonderfälle.`);
}
