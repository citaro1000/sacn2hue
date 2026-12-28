// MVR-Dateien lesen, wie grandMA3 sie aus dem Patch exportiert.
// Eine MVR-Datei ist ein ZIP mit der Szenenbeschreibung (Fixtures, Adressen)
// und je Fixture-Typ einer GDTF-Datei (wieder ein ZIP) mit der Kanalbelegung.
// Läuft im Browser und in Node; gelesen wird nur, was gebraucht wird.
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.Mvr = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const MAX_FIXTURES = 5000;
  const MAX_CELLS = 512; // je Fixture
  const MAX_XML_BYTES = 64 * 1024 * 1024;

  class MvrError extends Error {
    constructor(code, message) {
      super(message);
      this.code = code;
    }
  }

  // ------------------------------------------------------------------ ZIP

  const u16 = (b, o) => b[o] | (b[o + 1] << 8);
  const u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;

  function decodeText(bytes) {
    return new TextDecoder("utf-8").decode(bytes);
  }

  /** Quelle aus Bytes im Speicher. */
  function fromBytes(bytes) {
    return { size: bytes.length, read: async (start, end) => bytes.subarray(start, end) };
  }

  /** Quelle aus einer Datei im Browser. Liest nur die angefragten Abschnitte. */
  function fromFile(file) {
    return {
      size: file.size,
      read: async (start, end) => new Uint8Array(await file.slice(start, end).arrayBuffer()),
    };
  }

  async function browserInflate(data) {
    if (typeof DecompressionStream !== "function") {
      throw new MvrError("no_inflate", "Dieser Browser kann die Datei nicht entpacken. Nimm einen aktuellen Browser.");
    }
    const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  /**
   * Liest das Inhaltsverzeichnis eines ZIP-Archivs.
   * @param {{size:number, read:(start:number,end:number)=>Promise<Uint8Array>}} source
   * @param {(data:Uint8Array)=>Promise<Uint8Array>|Uint8Array} inflate
   */
  async function readZip(source, inflate) {
    const broken = () => new MvrError("not_zip", "Die Datei ist kein lesbares ZIP-Archiv.");
    if (!(source.size >= 22)) throw broken();
    const tailLength = Math.min(source.size, 65557);
    const tail = await source.read(source.size - tailLength, source.size);
    let end = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (u32(tail, i) === 0x06054b50) {
        end = i;
        break;
      }
    }
    if (end < 0) throw broken();
    const count = u16(tail, end + 10);
    const dirSize = u32(tail, end + 12);
    const dirOffset = u32(tail, end + 16);
    if (count === 0xffff || dirSize === 0xffffffff || dirOffset === 0xffffffff) {
      throw new MvrError("zip64", "Die Datei ist zu groß. Exportier nur die Fixtures, die du brauchst.");
    }
    if (dirOffset + dirSize > source.size) throw broken();

    const dir = await source.read(dirOffset, dirOffset + dirSize);
    const entries = new Map();
    let o = 0;
    for (let i = 0; i < count; i++) {
      if (o + 46 > dir.length || u32(dir, o) !== 0x02014b50) throw broken();
      const nameLength = u16(dir, o + 28);
      const entry = {
        method: u16(dir, o + 10),
        packed: u32(dir, o + 20),
        size: u32(dir, o + 24),
        offset: u32(dir, o + 42),
      };
      entries.set(decodeText(dir.subarray(o + 46, o + 46 + nameLength)), entry);
      o += 46 + nameLength + u16(dir, o + 30) + u16(dir, o + 32);
    }

    return {
      names: [...entries.keys()],
      async read(name) {
        const entry = entries.get(name);
        if (!entry) throw new MvrError("no_entry", `„${name}“ fehlt in der Datei.`);
        if (entry.size > MAX_XML_BYTES || entry.packed > MAX_XML_BYTES) {
          throw new MvrError("too_large", `„${name}“ ist zu groß zum Einlesen.`);
        }
        const head = await source.read(entry.offset, entry.offset + 30);
        if (head.length < 30 || u32(head, 0) !== 0x04034b50) throw broken();
        const start = entry.offset + 30 + u16(head, 26) + u16(head, 28);
        const data = await source.read(start, start + entry.packed);
        if (data.length !== entry.packed) throw broken();
        if (entry.method === 0) return data;
        if (entry.method !== 8) throw new MvrError("zip_method", `„${name}“ ist auf eine Art gepackt, die sacn2hue nicht lesen kann.`);
        try {
          return await inflate(data);
        } catch (err) {
          if (err instanceof MvrError) throw err;
          throw broken();
        }
      },
    };
  }

  // ------------------------------------------------------------------ XML

  const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

  function decodeEntities(text) {
    if (text.indexOf("&") < 0) return text;
    return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (all, name) => {
      if (name[0] === "#") {
        const code = name[1] === "x" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
        return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
      }
      return Object.prototype.hasOwnProperty.call(ENTITIES, name) ? ENTITIES[name] : all;
    });
  }

  /**
   * Kleiner XML-Leser für die maschinell erzeugten Dateien in MVR und GDTF.
   * @returns {{name:string, attrs:Object<string,string>, children:Array, text:string}}
   */
  function parseXml(text) {
    const fail = () => new MvrError("bad_xml", "Die Beschreibung in der Datei ist beschädigt.");
    const root = { name: "", attrs: {}, children: [], text: "" };
    const stack = [root];
    const length = text.length;
    let i = 0;
    while (i < length) {
      const lt = text.indexOf("<", i);
      const top = stack[stack.length - 1];
      if (lt < 0) {
        top.text += text.slice(i);
        break;
      }
      if (lt > i) top.text += text.slice(i, lt);

      if (text.startsWith("<!--", lt)) {
        const close = text.indexOf("-->", lt + 4);
        if (close < 0) throw fail();
        i = close + 3;
      } else if (text.startsWith("<![CDATA[", lt)) {
        const close = text.indexOf("]]>", lt + 9);
        if (close < 0) throw fail();
        top.text += text.slice(lt + 9, close).replace(/&/g, "&amp;");
        i = close + 3;
      } else if (text[lt + 1] === "?" || text[lt + 1] === "!") {
        const close = text.indexOf(">", lt + 2);
        if (close < 0) throw fail();
        i = close + 1;
      } else if (text[lt + 1] === "/") {
        const close = text.indexOf(">", lt + 2);
        if (close < 0 || stack.length < 2 || top.name !== text.slice(lt + 2, close).trim()) throw fail();
        top.text = decodeEntities(top.text);
        stack.pop();
        i = close + 1;
      } else {
        // Anfang eines Elements: das schließende ">" suchen, Anführungszeichen beachten
        let j = lt + 1;
        let quote = "";
        for (; j < length; j++) {
          const c = text[j];
          if (quote) {
            if (c === quote) quote = "";
          } else if (c === '"' || c === "'") quote = c;
          else if (c === ">") break;
        }
        if (j >= length) throw fail();
        let inner = text.slice(lt + 1, j);
        const selfClosing = inner.endsWith("/");
        if (selfClosing) inner = inner.slice(0, -1);
        const nameMatch = /^[^\s]+/.exec(inner);
        if (!nameMatch) throw fail();
        const node = { name: nameMatch[0], attrs: {}, children: [], text: "" };
        const attrPattern = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
        const rest = inner.slice(node.name.length);
        let m;
        while ((m = attrPattern.exec(rest))) node.attrs[m[1]] = decodeEntities(m[2] !== undefined ? m[2] : m[3]);
        top.children.push(node);
        if (!selfClosing) stack.push(node);
        i = j + 1;
      }
    }
    if (stack.length !== 1 || root.children.length === 0) throw fail();
    return root.children[0];
  }

  const kid = (node, name) => (node ? node.children.find((c) => c.name === name) : undefined);
  const kids = (node, name) => (node ? node.children.filter((c) => c.name === name) : []);
  const textOf = (node) => (node ? node.text.trim() : "");

  // ----------------------------------------------------------------- GDTF

  // Attribut des Kanals -> Rolle in sacn2hue
  const ROLES = {
    Dimmer: "dim",
    ColorAdd_R: "r",
    ColorAdd_G: "g",
    ColorAdd_B: "b",
    ColorRGB_Red: "r",
    ColorRGB_Green: "g",
    ColorRGB_Blue: "b",
    Shutter1: "shutter",
    Shutter1Strobe: "shutter",
  };

  // Kindelemente einer Geometrie, die selbst keine Geometrie sind
  const NOT_GEOMETRY = new Set(["Break", "PinPatch", "Protocol"]);

  function integer(text, fallback) {
    const s = String(text == null ? "" : text).trim();
    const n = Number(s);
    return s !== "" && Number.isInteger(n) ? n : fallback;
  }

  /** DMX-Adresse aus GDTF oder MVR: "45" zählt absolut ab 1, "2.45" ist Universum.Kanal. */
  function absoluteAddress(text) {
    const s = String(text == null ? "" : text).trim();
    const dotted = /^(\d+)\.(\d+)$/.exec(s);
    if (dotted) {
      const u = Number(dotted[1]);
      const a = Number(dotted[2]);
      return u >= 1 && a >= 1 && a <= 512 ? (u - 1) * 512 + a : 0;
    }
    const n = integer(s, 0);
    return n > 0 ? n : 0;
  }

  /**
   * Liest aus einem Fixture-Typ, wo in einem DMX-Modus Dimmer, RGB und Shutter
   * liegen. Ein Typ mit mehreren farbigen Teilen (Pixel einer LED-Leiste) ergibt
   * mehrere Zellen; Dimmer und Shutter des Grundgeräts gelten dann für alle.
   *
   * @param {object} fixtureType Element <FixtureType> der GDTF-Beschreibung
   * @param {string} modeName
   * @returns {null|{cells:Array<{dim:?{brk:number,rel:number}, rgb:?{brk:number,rel:number}, shutter:?{brk:number,rel:number}}>, split:boolean}}
   *   null, wenn es den Modus nicht gibt. rel zählt ab 1 innerhalb des Breaks.
   *   split: Rot, Grün und Blau liegen nicht als drei Kanäle hintereinander.
   */
  function modeLayout(fixtureType, modeName) {
    const modes = kids(kid(fixtureType, "DMXModes"), "DMXMode");
    const wanted = String(modeName || "").trim();
    const mode =
      modes.find((m) => m.attrs.Name === wanted) ||
      modes.find((m) => String(m.attrs.Name || "").trim().toLowerCase() === wanted.toLowerCase());
    if (!mode) return null;

    const top = (kid(fixtureType, "Geometries") || { children: [] }).children;
    const topByName = new Map(top.map((g) => [g.attrs.Name, g]));
    const rootGeometry = topByName.get(mode.attrs.Geometry) || top[0];

    // Jede Geometrie im Baum des Modus ist ein Vorkommen. Eine Referenz auf eine
    // Geometrie der obersten Ebene ist ein Vorkommen mit eigenem Adressversatz.
    const instancesByName = new Map(); // Name der Geometrie -> Vorkommen
    let order = 0;
    const add = (name, instance) => {
      if (!instancesByName.has(name)) instancesByName.set(name, []);
      instancesByName.get(name).push(instance);
    };
    const namesIn = (node, into) => {
      into.push(node.attrs.Name);
      for (const child of node.children) if (!NOT_GEOMETRY.has(child.name) && child.name !== "GeometryReference") namesIn(child, into);
      return into;
    };
    const walk = (node, depth) => {
      if (!node || depth > 40) return;
      if (node.name === "GeometryReference") {
        const target = topByName.get(node.attrs.Geometry);
        if (!target) return;
        const offsets = new Map();
        let first = 0;
        for (const b of kids(node, "Break")) {
          const brk = integer(b.attrs.DMXBreak, 1);
          if (!first) first = brk;
          offsets.set(brk, absoluteAddress(b.attrs.DMXOffset === undefined ? "1" : b.attrs.DMXOffset) || 1);
        }
        const instance = { order: order++, offsets, first: first || 1, roles: {} };
        for (const name of namesIn(target, [])) add(name, instance);
        return;
      }
      add(node.attrs.Name, { order: order++, offsets: null, first: 1, roles: {} });
      for (const child of node.children) if (!NOT_GEOMETRY.has(child.name)) walk(child, depth + 1);
    };
    walk(rootGeometry, 0);

    for (const channel of kids(kid(mode, "DMXChannels"), "DMXChannel")) {
      const role = ROLES[(kid(channel, "LogicalChannel") || { attrs: {} }).attrs.Attribute];
      if (!role) continue;
      const offset = integer(String(channel.attrs.Offset || "").split(",")[0], 0); // erster Wert: grobes Byte
      if (offset < 1) continue; // Kanal ohne DMX-Adresse
      for (const instance of instancesByName.get(channel.attrs.Geometry) || []) {
        if (instance.roles[role]) continue;
        const brk = channel.attrs.DMXBreak === "Overwrite" ? instance.first : integer(channel.attrs.DMXBreak, 1);
        const base = instance.offsets ? instance.offsets.get(brk) || 1 : 1;
        instance.roles[role] = { brk, rel: base + offset - 1 };
      }
    }

    const all = [...new Set([...instancesByName.values()].flat())].sort((a, b) => a.order - b.order);
    const coloured = all.filter((i) => i.roles.r || i.roles.g || i.roles.b);
    const parts = coloured.length ? coloured : all.filter((i) => i.roles.dim);
    const master = (role) => (all.find((i) => i.roles[role] && !parts.includes(i)) || { roles: {} }).roles[role] || null;
    const masterDim = master("dim");
    const masterShutter = master("shutter");

    let split = false;
    const cells = parts.slice(0, MAX_CELLS).map((instance) => {
      const { r, g, b } = instance.roles;
      let rgb = null;
      if (r || g || b) {
        const inRow = r && g && b && r.brk === g.brk && g.brk === b.brk && g.rel === r.rel + 1 && b.rel === r.rel + 2;
        if (inRow) rgb = r;
        else split = true;
      }
      return { dim: instance.roles.dim || masterDim, rgb, shutter: instance.roles.shutter || masterShutter };
    });
    if (!cells.length && masterShutter) cells.push({ dim: null, rgb: null, shutter: masterShutter });
    return { cells, split };
  }

  // ------------------------------------------------------------------ MVR

  function collect(node, name, into) {
    for (const child of node.children) {
      if (child.name === name) into.push(child);
      collect(child, name, into);
    }
    return into;
  }

  /** Sucht die GDTF-Datei zu einer Angabe aus der Szene; Schreibweisen weichen ab. */
  function findSpec(names, spec) {
    if (!spec) return undefined;
    const lower = spec.toLowerCase();
    const tries = [lower, lower + ".gdtf", lower.replace(/\.gdtf$/, "")];
    return names.find((n) => tries.includes(n.toLowerCase())) || names.find((n) => tries.includes(n.toLowerCase().split("/").pop()));
  }

  /**
   * Liest eine MVR-Datei.
   * @param {{size:number, read:Function}} source siehe fromFile() und fromBytes()
   * @param {{inflate?:Function}} [options] eigene Entpack-Funktion, sonst die des Browsers
   * @returns {Promise<{provider:string, fixtures:Array<{id:string,name:string,type:string,mode:string,address:number,cells:number[][],note:string}>, multipatch:number}>}
   *   address: Startadresse, absolut ab 1 (513 ist 2.001), 0 = nicht gepatcht.
   *   cells: je Zelle [Dimmer, RGB, Shutter] als absolute DMX-Adresse ab 1, 0 = fehlt.
   *   note: "" oder der Grund, warum sich das Fixture nicht oder nur teilweise nutzen lässt.
   */
  async function readMvr(source, options) {
    const inflate = (options && options.inflate) || browserInflate;
    const zip = await readZip(source, inflate);
    const sceneName = zip.names.find((n) => /(^|\/)GeneralSceneDescription\.xml$/i.test(n));
    if (!sceneName) {
      throw new MvrError("no_scene", "Das ist keine MVR-Datei: Die Szenenbeschreibung fehlt.");
    }
    const scene = parseXml(decodeText(await zip.read(sceneName)));
    if (scene.name !== "GeneralSceneDescription") {
      throw new MvrError("no_scene", "Das ist keine MVR-Datei: Die Szenenbeschreibung ist unbekannt aufgebaut.");
    }
    const elements = collect(scene, "Fixture", []);

    const types = new Map(); // GDTF-Angabe -> { label, fixtureType } oder null
    const loadType = async (spec) => {
      if (types.has(spec)) return types.get(spec);
      let type = null;
      const entry = findSpec(zip.names, spec);
      if (entry) {
        try {
          const inner = await readZip(fromBytes(await zip.read(entry)), inflate);
          const descriptionName = inner.names.find((n) => n.toLowerCase() === "description.xml");
          const fixtureType = kid(parseXml(decodeText(await inner.read(descriptionName))), "FixtureType");
          if (fixtureType) {
            const label = [fixtureType.attrs.Manufacturer, fixtureType.attrs.Name].filter(Boolean).join(" ").trim();
            type = { label, fixtureType, layouts: new Map() };
          }
        } catch (err) {
          if (err.code === "no_inflate") throw err;
          type = null; // beschädigter Typ: Das Fixture bleibt in der Liste, mit Hinweis
        }
      }
      types.set(spec, type);
      return type;
    };

    const fixtures = [];
    let multipatch = 0;
    for (const el of elements) {
      // Multipatch-Kopien tragen keine eigene Nummer; es zählt das Hauptgerät.
      if (el.attrs.multipatch) {
        multipatch += 1;
        continue;
      }
      let id = textOf(kid(el, "FixtureID"));
      if (id === "" || id === "0") {
        const numeric = integer(textOf(kid(el, "FixtureIDNumeric")), 0);
        id = numeric > 0 ? String(numeric) : "";
      }
      const spec = textOf(kid(el, "GDTFSpec"));
      const mode = textOf(kid(el, "GDTFMode"));
      const starts = new Map();
      for (const a of kids(kid(el, "Addresses"), "Address")) {
        const abs = absoluteAddress(a.text);
        if (abs > 0) starts.set(integer(a.attrs.break, 0), abs);
      }
      const fixture = {
        id,
        name: String(el.attrs.name || "").trim(),
        type: spec.replace(/\.gdtf$/i, ""),
        mode,
        address: starts.size ? starts.get(Math.min(...starts.keys())) : 0,
        cells: [],
        note: "",
      };
      fixtures.push(fixture);
      if (fixtures.length > MAX_FIXTURES) {
        throw new MvrError("too_many", `Mehr als ${MAX_FIXTURES} Fixtures gehen nicht. Exportier nur die, die du brauchst.`);
      }

      const type = spec ? await loadType(spec) : null;
      if (type && type.label) fixture.type = type.label;
      if (starts.size === 0) {
        fixture.note = "unpatched";
        continue;
      }
      if (!type) {
        fixture.note = "no_type";
        continue;
      }
      if (!type.layouts.has(mode)) type.layouts.set(mode, modeLayout(type.fixtureType, mode));
      const layout = type.layouts.get(mode);
      if (!layout) {
        fixture.note = "no_mode";
        continue;
      }
      // GDTF zählt Breaks ab 1, MVR ab 0. Hat das Fixture nur eine Adresse, gilt sie.
      const only = starts.size === 1 ? [...starts.values()][0] : 0;
      const place = (channel) => {
        if (!channel) return 0;
        const start = starts.has(channel.brk - 1) ? starts.get(channel.brk - 1) : only;
        return start ? start + channel.rel - 1 : 0;
      };
      fixture.cells = layout.cells.map((cell) => [place(cell.dim), place(cell.rgb), place(cell.shutter)]);
      if (!fixture.cells.some((c) => c[0] || c[1])) {
        fixture.cells = [];
        fixture.note = layout.split ? "rgb_split" : "no_channels";
      } else if (layout.split) {
        fixture.note = "rgb_split";
      }
    }

    let provider = [scene.attrs.provider, scene.attrs.providerVersion].filter(Boolean).join(" ");
    if (!provider) {
      // Ältere Dateien nennen das Programm unter UserData.
      const data = kids(kid(scene, "UserData"), "Data").find((d) => d.attrs.provider);
      if (data) provider = [data.attrs.provider, data.attrs.ver].filter(Boolean).join(" ");
    }
    return { provider, fixtures, multipatch };
  }

  return { readMvr, readZip, parseXml, modeLayout, fromFile, fromBytes, absoluteAddress, MvrError, MAX_FIXTURES, MAX_CELLS };
});
