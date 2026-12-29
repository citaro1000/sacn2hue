"use strict";
// Patch-Import aus grandMA3: Die Oberfläche liest die MVR-Datei im Browser
// (public/mvr.js) und schickt nur die Fixtures mit ihren Adressen hierher.
// Dieses Modul prüft sie, gleicht sie über die Fixture-ID mit den Lampen und
// Gruppen ab und überträgt die Adressen in den Patch.

const { checkAddress } = require("../public/address");

const MAX_FIXTURES = 5000;
const MAX_CELLS = 512; // Subfixtures je Fixture
const MAX_CELLS_TOTAL = 40000;
const MAX_ABSOLUTE = 63999 * 512;
const NOTES = new Set(["", "unpatched", "no_type", "no_mode", "no_channels", "rgb_split"]);

class ImportError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const TYPES_HINT = "Unter „Fixture-Typen“ kannst du die Kanäle eintragen.";
const SPLIT_TEXT = "Rot, Grün und Blau liegen nicht auf drei Kanälen hintereinander (zum Beispiel bei 16 Bit)";

/** Schreibt Nummern einheitlich: "007" und "7" meinen dasselbe Fixture. */
function cleanId(text) {
  const s = String(text == null ? "" : text).trim();
  return /^\d+$/.test(s) ? String(Number(s)) : s;
}

/**
 * Prüft eine Fixture-ID, wie man sie einer Lampe gibt: "101" oder "21.3" für
 * das dritte Subfixture von Fixture 21.
 * @returns {string|null} null bei leerer Eingabe
 */
function checkFid(text) {
  // Der Ziffernblock am Handy hat je nach Sprache ein Komma statt des Punkts.
  const s = String(text == null ? "" : text).trim().replace(",", ".");
  if (s === "") return null;
  const m = /^([A-Za-z0-9_-]{1,16})(?:\.(\d{1,4}))?$/.exec(s);
  if (!m) {
    throw new ImportError("bad_fid", "Eine Fixture-ID sieht so aus: 101, oder 21.3 für ein Subfixture.");
  }
  return m[2] === undefined ? cleanId(m[1]) : `${cleanId(m[1])}.${Number(m[2])}`;
}

/**
 * Fortlaufende Fixture-IDs ab einer Start-ID: 101, 102, ... oder 21.1, 21.2, ...
 * @returns {string[]}
 */
function sequence(start, count) {
  const first = checkFid(start);
  const m = first && /^(.*?)(\d+)$/.exec(first);
  if (!m) {
    throw new ImportError("bad_fid", "Die Start-ID braucht am Ende eine Zahl, zum Beispiel 101 oder 21.1.");
  }
  const out = [];
  for (let i = 0; i < count; i++) out.push(checkFid(m[1] + (Number(m[2]) + i)));
  return out;
}

function text(value, max) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").trim().slice(0, max);
}

/**
 * Prüft, was die Oberfläche aus der MVR-Datei gelesen hat, und bringt es in
 * die Form, in der es im Projekt gespeichert wird.
 * @param {object} body { file, provider, fixtures: [{ id, name, type, mode, cells: [[dim, rgb, shutter]], note }] }
 *   Adressen zählen absolut ab 1 (513 ist 2.001), 0 heißt: gibt es nicht.
 */
function checkImport(body) {
  const list = body && body.fixtures;
  if (!Array.isArray(list)) throw new ImportError("bad_import", "Der Import ist nicht lesbar.");
  if (list.length === 0) throw new ImportError("empty", "In der Datei steht kein Fixture.");
  if (list.length > MAX_FIXTURES) {
    throw new ImportError("too_many", `Mehr als ${MAX_FIXTURES} Fixtures gehen nicht. Exportier nur die, die du brauchst.`);
  }
  let total = 0;
  const fixtures = list.map((f) => {
    if (!f || typeof f !== "object" || !Array.isArray(f.cells)) throw new ImportError("bad_import", "Der Import ist nicht lesbar.");
    const cells = f.cells.slice(0, MAX_CELLS).map((cell) => {
      if (!Array.isArray(cell) || cell.length !== 3 || !cell.every((n) => Number.isInteger(n) && n >= 0 && n <= MAX_ABSOLUTE)) {
        throw new ImportError("bad_import", "Der Import ist nicht lesbar.");
      }
      return cell.join(",");
    });
    total += cells.length;
    return {
      id: cleanId(text(f.id, 24)),
      name: text(f.name, 80),
      type: text(f.type, 120),
      mode: text(f.mode, 80),
      address: Number.isInteger(f.address) && f.address > 0 && f.address <= MAX_ABSOLUTE ? f.address : 0,
      // als Text, damit die Einstellungsdatei nicht je Zahl eine Zeile bekommt
      cells: cells.join(";"),
      note: NOTES.has(f.note) ? f.note : "",
    };
  });
  if (total > MAX_CELLS_TOTAL) {
    throw new ImportError("too_many", "Die Datei enthält zu viele Subfixtures. Exportier nur die Fixtures, die du brauchst.");
  }
  return { file: text(body.file, 120) || "MVR-Datei", provider: text(body.provider, 80), at: Date.now(), fixtures };
}

// ------------------------------------------------------------ Fixture-Typen
// Nicht jede Datei nennt die Kanäle ihrer Fixture-Typen; manche Programme
// schreiben nur einen Dimmer hinein. Für solche Fälle lässt sich je Typ und
// Modus von Hand festlegen, auf welchem Kanal des Geräts Dimmer, RGB und
// Shutter liegen. Das gilt dann für alle Fixtures dieses Typs, in jedem Import.

const typeKey = (type, mode) => `${type}\n${mode}`;

/**
 * Prüft eine von Hand eingetragene Kanalbelegung.
 * @param {object} body { dim, rgb, shutter }: Kanal im Gerät ab 1, leer oder 0 = gibt es nicht
 * @returns {{dim:number,rgb:number,shutter:number}|null} null, wenn nichts eingetragen ist
 */
function checkLayout(body) {
  const read = (value, label, max) => {
    if (value === null || value === undefined || value === "" || value === 0) return 0;
    const n = Number(value);
    if (!Number.isInteger(n) || n < 1 || n > max) {
      throw new ImportError("bad_layout", `${label}: Der Kanal im Gerät ist eine ganze Zahl von 1 bis ${max}.`);
    }
    return n;
  };
  const layout = { dim: read(body.dim, "Dimmer", 512), rgb: read(body.rgb, "RGB", 510), shutter: read(body.shutter, "Shutter", 512) };
  return layout.dim || layout.rgb || layout.shutter ? layout : null;
}

/** Bringt gespeicherte Kanalbelegungen in Form und verwirft Unbrauchbares. */
function cleanTypes(types) {
  const out = {};
  if (!types || typeof types !== "object") return out;
  for (const [key, value] of Object.entries(types)) {
    try {
      const layout = checkLayout(value || {});
      if (layout && key.includes("\n")) out[key] = layout;
    } catch (_) {}
  }
  return out;
}

/** Was die Datei über einen Typ sagt: Kanäle im Gerät, oder die Zahl der Subfixtures. */
function fileLayout(fixture) {
  const cells = decodeCells(fixture.cells);
  if (cells.length !== 1 || !fixture.address) return { layout: null, parts: cells.length };
  const relative = (absolute) => {
    const n = absolute ? absolute - fixture.address + 1 : 0;
    return n >= 1 && n <= 512 ? n : 0;
  };
  return { layout: { dim: relative(cells[0][0]), rgb: relative(cells[0][1]), shutter: relative(cells[0][2]) }, parts: 1 };
}

/**
 * Die Fixture-Typen eines Imports für die Oberfläche.
 * @returns {Array<{type:string,mode:string,count:number,file:?object,parts:number,manual:?object}>}
 */
function listTypes(mvr, types) {
  const seen = new Map();
  for (const fixture of mvr.fixtures) {
    const key = typeKey(fixture.type, fixture.mode);
    let entry = seen.get(key);
    if (!entry) {
      entry = { type: fixture.type, mode: fixture.mode, count: 0, file: null, parts: 0, manual: types[key] || null };
      seen.set(key, entry);
    }
    entry.count += 1;
    // Das erste gepatchte Fixture des Typs zeigt, was die Datei hergibt.
    if (!entry.file && entry.parts === 0 && fixture.address) {
      const { layout, parts } = fileLayout(fixture);
      entry.file = layout;
      entry.parts = parts;
    }
  }
  return [...seen.values()].sort((a, b) => b.count - a.count || a.type.localeCompare(b.type, "de") || a.mode.localeCompare(b.mode, "de"));
}

/** Prüft einen gespeicherten Import beim Laden der Einstellungen. */
function validStored(mvr) {
  return Boolean(
    mvr && typeof mvr === "object" && Array.isArray(mvr.fixtures) &&
      mvr.fixtures.every((f) => f && typeof f.id === "string" && typeof f.cells === "string")
  );
}

function decodeCells(cells) {
  return cells === "" ? [] : cells.split(";").map((cell) => cell.split(",").map(Number));
}

/** Absolute Adresse -> { u, a }, null wenn es sie nicht gibt. Wirft, wenn sie nicht passt. */
function toAddress(absolute, footprint) {
  if (!absolute) return null;
  return checkAddress({ u: Math.floor((absolute - 1) / 512) + 1, a: ((absolute - 1) % 512) + 1 }, footprint);
}

function unusable(fixture) {
  const n = `Fixture ${fixture.id}`;
  switch (fixture.note) {
    case "unpatched":
      return `${n} hat im Export keine DMX-Adresse.`;
    case "no_type":
      return `Zu ${n} fehlt der Fixture-Typ in der Datei. ${TYPES_HINT}`;
    case "no_mode":
      return `Den Modus „${fixture.mode}“ von ${n} gibt es im Fixture-Typ nicht. ${TYPES_HINT}`;
    case "rgb_split":
      return `${n} lässt sich nicht übernehmen: ${SPLIT_TEXT}. ${TYPES_HINT}`;
    default:
      return `${n} hat laut Datei weder Dimmer noch RGB. ${TYPES_HINT}`;
  }
}

/**
 * Sucht zu einer Fixture-ID die Adressen im Import.
 * @param {Map<string,object>} index Fixture-ID -> Fixture
 * @param {object} [types] von Hand eingetragene Kanalbelegungen je Typ und Modus
 * @returns {{status:"none"}|{status:"problem",text:string}|{status:"ok",fixture:object,entry:object,hint:string}}
 */
/** Sucht das Fixture zu einer Fixture-ID; „21.3“ meint das dritte Subfixture von 21. */
function locate(index, fid) {
  if (!fid) return { fixture: null, sub: null };
  if (index.has(fid)) return { fixture: index.get(fid), sub: null };
  const m = /^(.+)\.(\d+)$/.exec(fid);
  if (m && index.has(m[1])) return { fixture: index.get(m[1]), sub: Number(m[2]) };
  return { fixture: null, sub: null };
}

function resolve(index, fid, types = {}) {
  if (!fid) return { status: "none" };
  const problem = (message) => ({ status: "problem", text: message });

  const { fixture, sub } = locate(index, fid);
  if (!fixture) return problem(`Im Export gibt es kein Fixture ${fid}.`);

  // Eine von Hand eingetragene Kanalbelegung geht dem vor, was in der Datei steht.
  const manual = types[typeKey(fixture.type, fixture.mode)];
  if (manual && !fixture.address) return problem(unusable({ ...fixture, note: "unpatched" }));
  // Ein Gerät endet mit seinem Universum: Ein Kanal dahinter ist keine Adresse
  // im nächsten Universum, sondern passt nicht.
  const room = fixture.address ? 512 - ((fixture.address - 1) % 512) : 0;
  let beyond = false;
  const at = (channel, footprint) => {
    if (!channel) return 0;
    if (channel + footprint - 1 > room) {
      beyond = true;
      return 0;
    }
    return fixture.address + channel - 1;
  };
  const cells = manual ? [[at(manual.dim, 1), at(manual.rgb, 3), at(manual.shutter, 1)]] : decodeCells(fixture.cells);
  if (cells.length === 0) return problem(unusable(fixture));
  if (sub === null && cells.length > 1) {
    return problem(`Fixture ${fixture.id} hat ${cells.length} Subfixtures. Schreib ${fixture.id}.1 bis ${fixture.id}.${cells.length}.`);
  }
  if (sub !== null && (sub < 1 || sub > cells.length)) {
    return problem(
      cells.length === 1 ? `Fixture ${fixture.id} hat keine Subfixtures.` : `Fixture ${fixture.id} hat nur ${cells.length} Subfixtures.`
    );
  }
  const cell = cells[sub === null ? 0 : sub - 1];

  const entry = { dim: null, rgb: null, shutter: null };
  let misfit = beyond;
  for (const [role, absolute, footprint] of [["dim", cell[0], 1], ["rgb", cell[1], 3], ["shutter", cell[2], 1]]) {
    try {
      entry[role] = toAddress(absolute, footprint);
    } catch (_) {
      misfit = true; // etwa RGB über eine Universumsgrenze hinweg
    }
  }
  if (!entry.dim && !entry.rgb) {
    if (misfit) return problem(`Die Adresse von Fixture ${fid} passt nicht in ein Universum.`);
    return problem(unusable({ ...fixture, id: fid, note: fixture.note === "rgb_split" && !manual ? "rgb_split" : "no_channels" }));
  }
  let hint = "";
  if (misfit) hint = "Ein Teil der Adressen passt nicht in ein Universum und fehlt.";
  else if (!entry.rgb && !manual && fixture.note === "rgb_split") hint = `Nur Dimmer: ${SPLIT_TEXT}. ${TYPES_HINT}`;
  else if (!entry.rgb && !manual) hint = `Nur Dimmer: Der Fixture-Typ in der Datei nennt keine Farbkanäle. ${TYPES_HINT}`;
  return {
    status: "ok",
    fixture: { id: fixture.id, name: fixture.name, type: fixture.type, mode: fixture.mode },
    entry,
    hint,
  };
}

function buildIndex(mvr) {
  const index = new Map();
  for (const fixture of mvr.fixtures) {
    if (fixture.id !== "" && !index.has(fixture.id)) index.set(fixture.id, fixture);
  }
  return index;
}

const sameAddress = (a, b) => (!a && !b) || Boolean(a && b && a.u === b.u && a.a === b.a);
const sameEntry = (a, b) => Boolean(b) && sameAddress(a.dim, b.dim) && sameAddress(a.rgb, b.rgb) && sameAddress(a.shutter, b.shutter);

/**
 * Stand des Abgleichs für die Oberfläche.
 * @param {object} mvr gespeicherter Import
 * @param {Object<string,string>} fids Lampenschlüssel -> Fixture-ID
 * @param {Array<{key:string}>} items alle Lampen und Gruppen
 * @param {object} patch aktueller Patch
 */
function overview(mvr, fids, items, patch, types = {}) {
  const index = buildIndex(mvr);
  const rows = {};
  let matched = 0;
  let open = 0;
  for (const item of items) {
    const row = resolve(index, fids[item.key], types);
    if (row.status === "ok") {
      matched += 1;
      row.applied = sameEntry(row.entry, patch[item.key]);
      if (!row.applied) open += 1;
    }
    rows[item.key] = row;
  }
  return {
    file: mvr.file,
    provider: mvr.provider || "",
    at: mvr.at,
    count: mvr.fixtures.length,
    usable: mvr.fixtures.filter((f) => f.cells !== "").length,
    // Fixtures mit Fixture-ID. Ohne die lässt sich nichts zuordnen.
    ids: index.size,
    types: listTypes(mvr, types),
    rows,
    matched,
    open,
  };
}

const SHORT_NOTES = {
  unpatched: "ohne Adresse",
  no_type: "Fixture-Typ fehlt in der Datei",
  no_mode: "Modus fehlt im Fixture-Typ",
  no_channels: "weder Dimmer noch RGB",
  rgb_split: "RGB nicht auf drei Kanälen hintereinander",
};

/** Die importierten Fixtures zum Nachschlagen, sortiert wie im Export. */
function listFixtures(mvr) {
  return mvr.fixtures.map((f) => {
    const parts = f.cells === "" ? 0 : f.cells.split(";").length;
    return {
      id: f.id,
      name: f.name,
      type: f.type,
      mode: f.mode,
      address: f.address ? { u: Math.floor((f.address - 1) / 512) + 1, a: ((f.address - 1) % 512) + 1 } : null,
      parts,
      note: SHORT_NOTES[f.note] || "",
    };
  });
}

/**
 * Überträgt die Adressen aller zugeordneten Lampen in den Patch.
 * @returns {number} Anzahl der Lampen, deren Patch sich geändert hat
 */
function applyImport(mvr, fids, items, patch, types = {}) {
  const index = buildIndex(mvr);
  let changed = 0;
  for (const item of items) {
    const row = resolve(index, fids[item.key], types);
    if (row.status !== "ok" || sameEntry(row.entry, patch[item.key])) continue;
    patch[item.key] = row.entry;
    changed += 1;
  }
  return changed;
}

/**
 * Nach einer Änderung an der Kanalbelegung eines Fixture-Typs: überträgt die
 * neuen Adressen in den Patch aller Geräte, denen ein Fixture dieses Typs
 * zugeordnet ist. So kommt bei den Lampen an, was eingetragen wurde.
 * @returns {{matched:number, changed:number, problems:number}} zugeordnete
 *   Geräte, davon neu gepatcht, davon ohne brauchbare Adresse
 */
function applyType(mvr, fids, items, patch, types, type, mode) {
  const index = buildIndex(mvr);
  const result = { matched: 0, changed: 0, problems: 0 };
  for (const item of items) {
    const { fixture } = locate(index, fids[item.key]);
    if (!fixture || fixture.type !== type || fixture.mode !== mode) continue;
    result.matched += 1;
    const row = resolve(index, fids[item.key], types);
    if (row.status !== "ok") {
      result.problems += 1;
    } else if (!sameEntry(row.entry, patch[item.key])) {
      patch[item.key] = row.entry;
      result.changed += 1;
    }
  }
  return result;
}

module.exports = { checkImport, checkFid, sequence, resolve, buildIndex, overview, applyImport, applyType, listFixtures, validStored, checkLayout, cleanTypes, listTypes, typeKey, cleanId, ImportError, MAX_FIXTURES };
