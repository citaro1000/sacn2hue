// sacn2hue – Oberfläche. Kein Framework, kein Build-Schritt.
(() => {
  "use strict";

  const { parseAddress, formatAddress } = window.Address;
  const Mvr = window.Mvr;
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    return node;
  };
  const esc = (s) =>
    String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  // Eingabefelder des Strobe-Bereichs und ihre Namen in den Einstellungen
  const STROBE_FIELDS = [
    ["strobe-from", "from"],
    ["strobe-to", "to"],
    ["strobe-min", "minHz"],
    ["strobe-max", "maxHz"],
  ];

  let S = null; // letzter vollständiger Stand vom Gerät
  let projectsShown = ""; // Liste, die gerade in der Projektauswahl steht
  let scopeShown = ""; // Liste, die gerade in „Gilt für“ steht
  let devicesShown = ""; // WLED-Geräte, die gerade aufgelistet sind
  let deviceLeds = new Map(); // WLED-Gerät -> Anzeige „erreichbar“
  let projectMode = null; // offenes Formular: "new", "rename" oder keines
  let rows = new Map(); // Lampenschlüssel -> Elemente der Zeile
  let rowsFor = "";
  let matchRows = new Map(); // Lampenschlüssel -> Zeile im Abgleich mit grandMA3
  let matchFor = "";
  let exportFor = 0; // Import, dessen Fixtures gerade aufgelistet sind
  let typesShown = ""; // Fixture-Typen, die gerade aufgelistet sind
  // Was aus der letzten Änderung an einem Fixture-Typ wurde: Typ und Modus -> Text.
  // Die Zeilen werden bei jeder Änderung neu aufgebaut, der Hinweis soll bleiben.
  const typeNotes = new Map();
  const typeNoteNodes = new Map();
  let typeNotesFor = null; // Import, zu dem die Hinweise gehören
  let scenesShown = ""; // Szenen, die gerade in der Auswahl stehen
  let haScenesShown = ""; // dasselbe für die Szenen aus Home Assistant
  let bleShown = ""; // Bluetooth-Lampen, die gerade aufgelistet sind
  let bleRows = new Map(); // Bluetooth-Lampe -> Elemente der Zeile
  let universesHtml = "";
  let refreshing = false;
  let toastTimer = null;
  let pairTimer = null;

  // ------------------------------------------------------------ Verbindung

  async function call(path, body) {
    const options =
      body === undefined
        ? {}
        : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
    let res;
    try {
      // Adressen relativ zur Seite. So läuft die Oberfläche auch unter einem
      // Unterpfad, etwa hinter dem Ingress von Home Assistant.
      res = await fetch(path.replace(/^\//, ""), options);
    } catch (_) {
      throw new Error("Das Gerät antwortet nicht.");
    }
    let data = null;
    try {
      data = await res.json();
    } catch (_) {}
    if (!res.ok) {
      const err = new Error((data && data.message) || `Fehler ${res.status}`);
      err.code = data && data.error;
      throw err;
    }
    return data;
  }

  function apply(state) {
    S = state;
    render();
  }

  async function refresh() {
    if (refreshing) return;
    refreshing = true;
    try {
      apply(await call("/api/state"));
    } catch (_) {
    } finally {
      refreshing = false;
    }
  }

  /** Führt eine Änderung aus und zeigt Fehler als kurze Meldung. */
  async function change(path, body, button) {
    if (button) button.disabled = true;
    try {
      apply(await call(path, body));
      return true;
    } catch (err) {
      toast(err.message);
      return false;
    } finally {
      if (button) button.disabled = false;
    }
  }

  function toast(text) {
    const node = $("toast");
    node.textContent = text;
    node.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (node.hidden = true), 6000);
  }

  function onLive(msg) {
    $("offline").hidden = true;
    if (!S) return refresh();
    S.status = msg.status;
    S.live = msg.live;
    if (msg.rev !== S.rev) refresh();
    else renderLive();
  }

  function listen() {
    let lastEvent = 0;
    let asking = false;
    const events = new EventSource("api/events");
    events.onmessage = (e) => {
      lastEvent = Date.now();
      onLive(JSON.parse(e.data));
    };

    // Manche Zwischenstationen halten den Ereignisstrom zurück. Kommt drei
    // Sekunden nichts an, fragt die Seite den Stand selbst ab, bis er wieder läuft.
    setInterval(async () => {
      if (asking || Date.now() - lastEvent < 3000) return;
      asking = true;
      try {
        onLive(await call("/api/live"));
      } catch (_) {
        $("offline").hidden = false;
      }
      asking = false;
    }, 500);
  }

  // ------------------------------------------------------------- Zeichnen

  function currentArea() {
    return S.areas.find((a) => a.id === S.areaId) || null;
  }

  function render() {
    const paired = Boolean(S.bridge);
    const area = currentArea();

    const out = $("output");
    out.setAttribute("aria-checked", String(S.settings.enabled));
    out.querySelector(".switch-label").textContent = S.settings.enabled ? "Ausgabe an" : "Ausgabe aus";

    // Projekt und Patch gibt es, sobald etwas zum Patchen da sein kann:
    // eine gekoppelte Bridge, ein WLED-Gerät oder eine Bluetooth-Lampe.
    const usable = paired || S.wled.length > 0 || S.ble.length > 0;
    $("pairing").hidden = paired;
    $("project").hidden = !usable;
    $("patch").hidden = !usable;
    $("area-bar").hidden = !paired;
    $("bridge").hidden = !paired;
    if (paired) $("bridge-info").textContent = `${S.bridge.name}, ${S.bridge.ip}`;

    // Projektauswahl. Nur neu aufbauen, wenn sich die Liste geändert hat,
    // sonst klappt eine gerade geöffnete Auswahl wieder zu.
    const projectSelect = $("project-select");
    const signature = S.projects.map((p) => p.id + "=" + p.name).join("|");
    if (signature !== projectsShown) {
      projectsShown = signature;
      projectSelect.replaceChildren(
        ...S.projects.map((p) => {
          const o = el("option");
          o.value = p.id;
          o.textContent = p.name;
          return o;
        })
      );
    }
    projectSelect.value = S.projectId;
    $("project-delete").disabled = S.projects.length < 2;
    $("project-delete").title = S.projects.length < 2 ? "Das letzte Projekt lässt sich nicht löschen." : "";

    // Bereichsauswahl
    const select = $("area");
    select.replaceChildren(
      ...S.areas.map((a) => {
        const o = el("option");
        o.value = a.id;
        o.textContent = `${a.name}, ${a.channels.length} ${a.channels.length === 1 ? "Lampe" : "Lampen"}`;
        return o;
      })
    );
    select.value = S.areaId || "";
    select.disabled = S.areas.length === 0;
    $("no-area").hidden = !paired || S.areas.length > 0;
    $("patch-body").hidden = !S.fixtures.some((g) => g.items.length > 0);

    renderRows(S.fixtures);
    renderScope();
    renderMatch();
    renderDevices();
    renderBle();
    renderScene();
    renderHaScene();

    // Verhalten ohne Signal
    $("mode-auto").checked = S.settings.mode === "auto";
    $("mode-always").checked = S.settings.mode === "always";
    if (document.activeElement !== $("release")) $("release").value = S.settings.releaseSeconds;

    // Strobe-Bereich
    for (const [id, field] of STROBE_FIELDS) {
      if (document.activeElement !== $(id)) $(id).value = S.settings.strobe[field];
    }

    $("version").textContent = `sacn2hue ${S.version}`;
    renderLive();
  }

  /** Baut die Patch-Liste: je Bereich oder Strip eine Überschrift, darunter die Zeilen. */
  function renderRows(groups) {
    const list = $("lamps");
    const signature = groups
      .map((g) => g.id + ":" + g.title + "|" + g.items.map((i) => i.key + "=" + i.name + "/" + (i.leds || "")).join("|"))
      .join("||");
    if (signature !== rowsFor) {
      rowsFor = signature;
      rows = new Map();
      list.replaceChildren();
      for (const group of groups) {
        const head = el("li", "lamp-group");
        head.textContent = group.title;
        const count = el("span");
        const n = group.items.length;
        count.textContent = group.kind === "wled" ? `${n} ${n === 1 ? "Gruppe" : "Gruppen"}` : `${n} ${n === 1 ? "Lampe" : "Lampen"}`;
        head.append(count);
        list.append(head);
        for (const item of group.items) {
          const row = buildRow(item);
          rows.set(item.key, row);
          list.append(row.li);
        }
      }
    }
    for (const [key, row] of rows) {
      const p = S.patch[key] || {};
      row.li.dataset.patched = String(Boolean(p.dim || p.rgb || p.shutter));
      // Der Platzhalter sagt, was ohne Adresse gilt.
      setField(row.dim, p.dim, p.rgb || p.shutter ? "voll" : "–");
      setField(row.rgb, p.rgb, p.dim || p.shutter ? "weiß" : "–");
      setField(row.shutter, p.shutter, p.dim || p.rgb ? "offen" : "–");
      row.rgb.span.textContent = p.rgb ? "–" + String(p.rgb.a + 2).padStart(3, "0") : "";
    }
  }

  /** Auswahl, worauf sich die Sammelaktionen unter dem Patch und unter dem Import beziehen. */
  function renderScope() {
    const groups = S.fixtures.filter((g) => g.items.length > 0);
    const signature = groups.map((g) => g.id + "=" + g.title).join("|");
    const rebuild = signature !== scopeShown;
    scopeShown = signature;
    for (const [id, wrap] of [["scope", "scope-wrap"], ["mvr-scope", "mvr-scope-wrap"]]) {
      const select = $(id);
      if (rebuild) {
        const keep = select.value;
        const options = [["all", "Alles"], ...groups.map((g) => [g.id, g.title])];
        select.replaceChildren(
          ...options.map(([value, text]) => {
            const o = el("option");
            o.value = value;
            o.textContent = text;
            return o;
          })
        );
        select.value = options.some(([value]) => value === keep) ? keep : "all";
      }
      // Bei nur einer Liste gibt es nichts auszuwählen.
      $(wrap).hidden = groups.length < 2;
      if (groups.length < 2) select.value = "all";
    }
  }

  /** Auswahl der Szene, die die Bridge nach dem Freigeben der Lampen zeigt. */
  function renderScene() {
    $("scene-box").hidden = !S.bridge;
    if (!S.bridge) return;
    const select = $("scene");
    const chosen = S.scene;
    const known = Boolean(chosen) && S.scenes.some((s) => s.id === chosen.id);
    const signature = JSON.stringify([S.scenes, chosen && !known ? chosen : null]);
    // Nicht neu aufbauen, solange die Auswahl offen ist.
    if (signature !== scenesShown && document.activeElement !== select) {
      scenesShown = signature;
      const option = (value, text) => {
        const o = el("option");
        o.value = value;
        o.textContent = text;
        return o;
      };
      const nodes = [option("", "Keine Szene")];
      if (chosen && !known) nodes.push(option(chosen.id, `${chosen.name} (nicht mehr auf der Bridge)`));
      // Szenen stehen unter ihrem Raum oder ihrer Zone.
      const groups = new Map();
      for (const s of S.scenes) {
        const name = s.group || "Ohne Raum";
        if (!groups.has(name)) {
          const g = el("optgroup");
          g.label = name;
          groups.set(name, g);
          nodes.push(g);
        }
        groups.get(name).append(option(s.id, s.name));
      }
      select.replaceChildren(...nodes);
    }
    select.value = chosen ? chosen.id : "";
    $("scene-test").disabled = !chosen;
  }

  /** Auswahl der Szene, die Home Assistant nach dem Freigeben auslöst. */
  function renderHaScene() {
    const ha = S.ha || { available: false, scenes: [], scene: null };
    $("ha-scene-box").hidden = !ha.available;
    if (!ha.available) return;
    const select = $("ha-scene");
    const chosen = ha.scene;
    const known = Boolean(chosen) && ha.scenes.some((s) => s.id === chosen.id);
    const signature = JSON.stringify([ha.scenes, chosen && !known ? chosen : null]);
    // Nicht neu aufbauen, solange die Auswahl offen ist.
    if (signature !== haScenesShown && document.activeElement !== select) {
      haScenesShown = signature;
      const option = (value, text) => {
        const o = el("option");
        o.value = value;
        o.textContent = text;
        return o;
      };
      const nodes = [option("", "Keine Szene")];
      if (chosen && !known) nodes.push(option(chosen.id, `${chosen.name} (nicht mehr in Home Assistant)`));
      for (const s of ha.scenes) nodes.push(option(s.id, s.name));
      select.replaceChildren(...nodes);
    }
    select.value = chosen ? chosen.id : "";
    $("ha-scene-test").disabled = !chosen;
  }

  /** Was aus der Szene in Home Assistant nach der letzten Freigabe wurde. */
  function renderHaNote() {
    const note = S.status.haNote;
    const node = $("ha-scene-note");
    const text = note ? (note.ok ? `Zuletzt: ${note.text}.` : note.text) : "";
    if (node.textContent !== text) node.textContent = text;
    if (note && !note.ok) node.dataset.state = "error";
    else delete node.dataset.state;
  }

  // ------------------------------------------------- Patch aus grandMA3

  /** Abgleich mit dem Import: je Gerät die Fixture-ID und das Fixture, das dazu im Export steht. */
  function renderMatch() {
    const m = S.mvr;
    $("mvr").hidden = !S.fixtures.some((g) => g.items.length > 0);
    $("mvr-pick").textContent = m ? "Andere Datei laden" : "MVR-Datei laden";
    $("mvr-pick").classList.toggle("primary", !m);
    $("mvr-info").textContent = m
      ? `${m.file}${m.provider ? ` aus ${m.provider}` : ""}: ${m.count} ${m.count === 1 ? "Fixture" : "Fixtures"}, ${m.usable} mit Dimmer oder RGB`
      : "";
    $("mvr-noids").hidden = !m || m.ids > 0;
    $("mvr-body").hidden = !m;
    if (!m || m.at !== exportFor) toggleExport(false);
    if (!m) return;

    const signature = S.fixtures
      .map((g) => g.id + ":" + g.title + "|" + g.items.map((i) => i.key + "=" + i.name).join("|"))
      .join("||");
    if (signature !== matchFor) {
      matchFor = signature;
      matchRows = new Map();
      const list = $("mvr-rows");
      list.replaceChildren();
      for (const group of S.fixtures) {
        if (group.items.length === 0) continue;
        const head = el("li", "lamp-group");
        head.textContent = group.title;
        list.append(head);
        for (const item of group.items) {
          const row = buildMatchRow(item);
          matchRows.set(item.key, row);
          list.append(row.li);
        }
      }
    }

    for (const [key, row] of matchRows) {
      const r = m.rows[key] || { status: "none" };
      row.li.dataset.state = r.status === "ok" ? (r.applied ? "ok" : "idle") : r.status === "problem" ? "error" : "off";
      if (document.activeElement !== row.input && !row.input.getAttribute("aria-invalid")) row.input.value = S.fids[key] || "";
      const shown = JSON.stringify(r);
      if (shown !== row.shown) {
        row.shown = shown;
        fillMatch(row.result, r);
      }
    }

    renderTypes(m.types);

    const total = matchRows.size;
    let text = `${m.matched} von ${total} ${total === 1 ? "Gerät hat" : "Geräten haben"} ein Fixture im Export.`;
    if (m.open) text += ` ${m.open} ${m.open === 1 ? "weicht" : "weichen"} vom Patch ab.`;
    else if (m.matched) text += " Der Patch stimmt damit überein.";
    else text += " Trag bei jedem Gerät die Fixture-ID aus grandMA3 ein.";
    $("mvr-summary").textContent = text;

    // Übernehmen lässt sich nur, was in der gewählten Liste noch abweicht.
    const scope = $("mvr-scope").value;
    const open = S.fixtures
      .filter((g) => scope === "all" || g.id === scope)
      .flatMap((g) => g.items)
      .filter((i) => m.rows[i.key] && m.rows[i.key].status === "ok" && !m.rows[i.key].applied).length;
    $("mvr-apply").disabled = open === 0;
  }

  function buildMatchRow(item) {
    const li = el("li", "match-row");
    const led = el("span", "led");
    led.setAttribute("aria-hidden", "true");
    const input = el("input", "addr-input fid");
    input.type = "text";
    input.inputMode = "decimal";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.placeholder = "ID";
    input.setAttribute("aria-label", `Fixture-ID für ${item.name}`);
    const name = el("span", "match-name");
    name.textContent = item.name;
    const result = el("div", "match-result");
    const error = el("span", "field-error");
    error.setAttribute("aria-live", "polite");

    input.addEventListener("focus", () => input.select());
    input.addEventListener("change", async () => {
      error.textContent = "";
      input.removeAttribute("aria-invalid");
      try {
        apply(await call("/api/mvr/id", { key: item.key, fid: input.value }));
      } catch (err) {
        error.textContent = err.message;
        input.setAttribute("aria-invalid", "true");
      }
    });
    input.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      e.preventDefault();
      // Enter übernimmt und springt zum nächsten Gerät.
      const keys = [...matchRows.keys()];
      const next = matchRows.get(keys[keys.indexOf(item.key) + 1]);
      if (next) next.input.focus();
      else input.blur();
    });
    li.append(led, input, name, result, error);
    return { li, input, result, error, shown: "" };
  }

  /** Schreibt, welches Fixture zu einer Fixture-ID gehört und welche Adressen es mitbringt. */
  function fillMatch(node, r) {
    node.replaceChildren();
    if (r.status === "none") return;
    if (r.status === "problem") {
      node.append(r.text);
      return;
    }
    const fixture = el("span", "match-fixture");
    fixture.textContent = r.fixture.name || `Fixture ${r.fixture.id}`;
    const type = el("small");
    type.textContent = [r.fixture.type, r.fixture.mode].filter(Boolean).join(", ");
    fixture.append(type);

    const addrs = el("span", "match-addrs");
    for (const [label, addr, footprint] of [["Dimmer", r.entry.dim, 1], ["RGB", r.entry.rgb, 3], ["Shutter", r.entry.shutter, 1]]) {
      if (!addr) continue;
      const part = el("span");
      const caption = el("i");
      caption.textContent = label;
      part.append(caption, " " + formatAddress(addr) + (footprint === 3 ? "–" + String(addr.a + 2).padStart(3, "0") : ""));
      addrs.append(part);
    }
    // Der Stand steht hinter den Adressen in derselben Zeile.
    const state = el("span", "match-state");
    state.textContent = r.applied ? "steht so im Patch" : "weicht vom Patch ab";
    addrs.append(state);
    node.append(fixture, addrs);
    if (r.hint) {
      const hint = el("span", "match-hint");
      hint.textContent = r.hint;
      node.append(hint);
    }
  }

  /** In Worten, wo Dimmer, RGB und Shutter eines Typs liegen. */
  function layoutText(l) {
    const parts = [];
    if (l.dim) parts.push(`Dimmer ${l.dim}`);
    if (l.rgb) parts.push(`RGB ${l.rgb} bis ${l.rgb + 2}`);
    if (l.shutter) parts.push(`Shutter ${l.shutter}`);
    return parts.join(", ");
  }

  /** Sagt, was eine Änderung an einem Fixture-Typ im Patch bewirkt hat. */
  function appliedText(a) {
    if (!a) return "";
    if (a.matched === 0) return "Gespeichert. Noch ist kein Gerät einem Fixture dieses Typs zugeordnet.";
    const stuck = a.problems
      ? ` Bei ${a.problems} ${a.problems === 1 ? "Gerät" : "Geräten"} ergibt das keine brauchbare Adresse, siehe Liste oben.`
      : "";
    if (a.changed) return `Im Patch geändert: ${a.changed} ${a.changed === 1 ? "Gerät" : "Geräte"}.${stuck}`;
    if (a.problems === a.matched) return `Gespeichert.${stuck}`;
    return `Gespeichert. Der Patch der zugeordneten Geräte stimmt schon.${stuck}`;
  }

  /** Fixture-Typen des Imports mit ihrer Kanalbelegung: aus der Datei oder von Hand. */
  function renderTypes(types) {
    // Hinweise gehören zu einem Import; mit einer anderen Datei beginnen sie neu.
    const loaded = S.mvr ? S.mvr.at : null;
    if (loaded !== typeNotesFor) {
      typeNotesFor = loaded;
      typeNotes.clear();
      typesShown = "";
    }
    const signature = JSON.stringify(types);
    const list = $("mvr-types-list");
    if (signature === typesShown) return;
    // Nicht neu aufbauen, während jemand in der Liste tippt.
    if (list.contains(document.activeElement) && document.activeElement.tagName === "INPUT") return;
    typesShown = signature;
    typeNoteNodes.clear();
    list.replaceChildren(
      ...types.map((t) => {
        const li = el("li", "type");
        const noteKey = t.type + "\n" + t.mode;
        const note = el("span", "type-note");
        note.setAttribute("aria-live", "polite");
        note.textContent = typeNotes.get(noteKey) || "";
        typeNoteNodes.set(noteKey, note);
        const name = el("span", "type-name");
        name.textContent = t.type || "Ohne Typ";
        const sub = el("small");
        const fromFile = t.parts > 1 ? `${t.parts} Subfixtures` : t.file && layoutText(t.file) ? layoutText(t.file) : "keine Kanäle";
        sub.textContent =
          `${t.mode || "Ohne Modus"}, ${t.count} ${t.count === 1 ? "Fixture" : "Fixtures"}. ` +
          (t.manual ? `Von Hand eingetragen. Laut Datei: ${fromFile}.` : `Laut Datei: ${fromFile}.`);
        name.append(sub);

        // Angezeigt wird, was gilt: der Eintrag von Hand, sonst die Angabe der Datei.
        const current = t.manual || t.file || { dim: 0, rgb: 0, shutter: 0 };
        const fields = el("span", "type-fields");
        const inputs = {};
        const error = el("span", "field-error");
        error.setAttribute("aria-live", "polite");
        const save = async (values) => {
          error.textContent = "";
          try {
            const result = await call("/api/mvr/type", { type: t.type, mode: t.mode, ...values });
            typeNotes.set(noteKey, appliedText(result.applied));
            apply(result);
          } catch (err) {
            typeNotes.delete(noteKey);
            error.textContent = err.message;
          }
          // Steht noch ein Feld der Liste im Fokus, bleibt die Zeile stehen: dort nachtragen.
          const shown = typeNoteNodes.get(noteKey);
          if (shown) shown.textContent = typeNotes.get(noteKey) || "";
        };
        for (const [key, label] of [["dim", "Dimmer"], ["rgb", "RGB"], ["shutter", "Shutter"]]) {
          const wrap = el("label");
          const input = el("input", "num");
          input.type = "number";
          input.min = "1";
          input.max = key === "rgb" ? "510" : "512";
          input.step = "1";
          input.inputMode = "numeric";
          input.placeholder = "–";
          input.value = current[key] || "";
          input.setAttribute("aria-label", `${label}-Kanal von ${t.type}, ${t.mode}`);
          input.addEventListener("focus", () => input.select());
          input.addEventListener("change", () => {
            input.blur(); // gibt die Liste zum Neuaufbau frei
            save({ dim: Number(inputs.dim.value) || null, rgb: Number(inputs.rgb.value) || null, shutter: Number(inputs.shutter.value) || null });
          });
          inputs[key] = input;
          wrap.append(label, input);
          fields.append(wrap);
        }
        li.append(name, fields);
        if (t.manual) {
          const reset = el("button", "btn quiet");
          reset.type = "button";
          reset.textContent = "Zurück zur Datei";
          reset.setAttribute("aria-label", `Kanäle von ${t.type}, ${t.mode} wieder aus der Datei nehmen`);
          reset.addEventListener("click", () => save({ dim: null, rgb: null, shutter: null }));
          li.append(reset);
        }
        li.append(note, error);
        return li;
      })
    );
  }

  /** Liste aller Fixtures des Imports zum Nachschlagen der Fixture-IDs. */
  async function toggleExport(open) {
    const box = $("mvr-fixtures");
    $("mvr-list").setAttribute("aria-expanded", String(open));
    box.hidden = !open;
    if (!open) return;
    exportFor = S.mvr.at;
    box.replaceChildren();
    let fixtures;
    try {
      ({ fixtures } = await call("/api/mvr/fixtures"));
    } catch (err) {
      const p = el("p");
      p.textContent = err.message;
      box.append(p);
      return;
    }
    const list = el("ul");
    const limit = 1000;
    for (const f of fixtures.slice(0, limit)) {
      const li = el("li");
      const id = el("span", "x-id");
      id.textContent = f.id || "–";
      const name = el("span", "x-name");
      name.textContent = f.name || "Ohne Namen";
      const sub = el("small");
      const notes = [[f.type, f.mode].filter(Boolean).join(", ")];
      if (f.parts > 1) notes.push(`${f.parts} Subfixtures: ${f.id}.1 bis ${f.id}.${f.parts}`);
      if (f.note) notes.push(f.note);
      sub.textContent = notes.filter(Boolean).join(". ");
      name.append(sub);
      const addr = el("span", "x-addr");
      addr.textContent = formatAddress(f.address);
      li.append(id, name, addr);
      list.append(li);
    }
    box.append(list);
    if (fixtures.length > limit) {
      const p = el("p");
      p.textContent = `Und ${fixtures.length - limit} weitere.`;
      box.append(p);
    }
  }

  /** Liste der WLED-Geräte mit ihrer Aufteilung in Gruppen. */
  function renderDevices() {
    const signature = JSON.stringify(S.wled);
    if (signature === devicesShown) return;
    // Nicht neu aufbauen, während jemand in der Liste tippt.
    if ($("wled-list").contains(document.activeElement) && document.activeElement.tagName === "INPUT") return;
    devicesShown = signature;
    deviceLeds = new Map();
    $("wled-list").replaceChildren(...S.wled.map(buildDevice));
  }

  function buildDevice(device) {
    const li = el("li", "device");
    const led = el("span", "led");
    led.setAttribute("aria-hidden", "true");
    deviceLeds.set(device.id, led);

    const name = el("span", "device-name");
    name.textContent = device.name;
    const sub = el("small");
    sub.textContent = `${device.ip}, ${device.count} LEDs`;
    name.append(sub);

    const remove = el("button", "btn quiet");
    remove.type = "button";
    remove.textContent = "Entfernen";
    remove.setAttribute("aria-label", `${device.name} entfernen`);
    twoStep(remove, "Wirklich entfernen?", () => change("/api/wled/remove", { id: device.id }, remove));

    const split = el("div", "device-split");
    const mode = el("select", "select");
    mode.setAttribute("aria-label", `Aufteilung von ${device.name}`);
    const modes = [["all", "Ein Stück"], ["size", "Gleich große Gruppen"]];
    if (device.segments > 0 || device.grouping.mode === "segments") modes.push(["segments", `Segmente aus WLED (${device.segments})`]);
    for (const [value, text] of modes) {
      const o = el("option");
      o.value = value;
      o.textContent = text;
      mode.append(o);
    }
    mode.value = device.grouping.mode;

    const size = el("input", "num");
    size.type = "number";
    size.min = "1";
    size.max = String(device.count);
    size.step = "1";
    size.inputMode = "numeric";
    size.value = device.grouping.size;
    size.setAttribute("aria-label", `LEDs je Gruppe bei ${device.name}`);
    size.addEventListener("focus", () => size.select());
    const sizeWrap = el("span");
    sizeWrap.append("je ", size, " LEDs");
    sizeWrap.hidden = device.grouping.mode !== "size";

    const result = el("span");
    result.textContent = `ergibt ${device.groups} ${device.groups === 1 ? "Gruppe" : "Gruppen"}`;
    const error = el("span", "field-error");
    error.setAttribute("aria-live", "polite");

    const save = async () => {
      error.textContent = "";
      try {
        apply(await call("/api/wled/update", { id: device.id, grouping: { mode: mode.value, size: Number(size.value) } }));
      } catch (err) {
        // Abgelehnt: Meldung zeigen und wieder anzeigen, was gilt.
        error.textContent = err.message;
        mode.value = device.grouping.mode;
        size.value = device.grouping.size;
        sizeWrap.hidden = device.grouping.mode !== "size";
      }
    };
    mode.addEventListener("change", () => {
      sizeWrap.hidden = mode.value !== "size";
      save();
    });
    size.addEventListener("change", () => {
      size.blur(); // gibt die Liste zum Neuaufbau frei
      save();
    });

    split.append(mode, sizeWrap, result);

    // Preset, das der Strip nach dem Freigeben zeigt
    const after = el("div", "device-after");
    const presetLabel = el("label");
    presetLabel.htmlFor = `preset-${device.id}`;
    presetLabel.textContent = "Nach dem Freigeben";
    const preset = el("select", "select");
    preset.id = `preset-${device.id}`;
    const presetOption = (value, text) => {
      const o = el("option");
      o.value = value;
      o.textContent = text;
      return o;
    };
    const chosen = device.preset;
    const known = Boolean(chosen) && device.presets.some((p) => p.id === chosen.id);
    preset.append(presetOption("", "Kein Preset"));
    if (chosen && !known) preset.append(presetOption(String(chosen.id), `${chosen.name} (nicht mehr auf dem Gerät)`));
    for (const p of device.presets) preset.append(presetOption(String(p.id), p.name));
    preset.value = chosen ? String(chosen.id) : "";

    const presetTest = el("button", "btn");
    presetTest.type = "button";
    presetTest.textContent = "Jetzt abrufen";
    presetTest.disabled = !chosen;
    presetTest.setAttribute("aria-label", `Preset auf ${device.name} jetzt abrufen`);
    const presetReload = el("button", "btn quiet");
    presetReload.type = "button";
    presetReload.textContent = "Presets neu einlesen";
    presetReload.setAttribute("aria-label", `Presets von ${device.name} neu einlesen`);

    /** Schickt eine Änderung für dieses Gerät; Fehler stehen in seiner Zeile. */
    const send = async (path, body, button) => {
      error.textContent = "";
      if (button) button.disabled = true;
      try {
        const result = await call(path, body);
        if (result && result.wled) apply(result);
        return true;
      } catch (err) {
        error.textContent = err.message;
        return false;
      } finally {
        if (button && button.isConnected) button.disabled = false;
      }
    };
    preset.addEventListener("change", async () => {
      const ok = await send("/api/wled/preset", { id: device.id, preset: preset.value === "" ? null : Number(preset.value) });
      // Abgelehnt: wieder anzeigen, was gilt.
      if (!ok) preset.value = chosen ? String(chosen.id) : "";
    });
    presetTest.addEventListener("click", () => send("/api/wled/preset/test", { id: device.id }, presetTest));
    presetReload.addEventListener("click", () => send("/api/wled/presets", { id: device.id }, presetReload));
    after.append(presetLabel, preset, presetTest, presetReload);

    li.append(led, name, remove, split, after, error);
    return li;
  }

  /** Liste der Bluetooth-Lampen. */
  function renderBle() {
    const signature = JSON.stringify(S.ble);
    if (signature === bleShown) return;
    // Nicht neu aufbauen, während jemand einen Namen tippt.
    if ($("ble-list").contains(document.activeElement) && document.activeElement.tagName === "INPUT") return;
    bleShown = signature;
    bleRows = new Map();
    $("ble-list").replaceChildren(
      ...S.ble.map((device) => {
        const li = el("li", "device");
        const led = el("span", "led");
        led.setAttribute("aria-hidden", "true");

        const name = el("span", "device-name");
        const input = el("input", "text");
        input.type = "text";
        input.maxLength = 40;
        input.autocomplete = "off";
        input.value = device.name;
        input.setAttribute("aria-label", `Name der Lampe ${device.address}`);
        const sub = el("small");
        sub.textContent = device.address;
        name.append(input, sub);
        input.addEventListener("change", async () => {
          input.blur(); // gibt die Liste zum Neuaufbau frei
          if (!(await change("/api/ble/update", { id: device.id, name: input.value }))) input.value = device.name;
        });
        input.addEventListener("keydown", (e) => {
          if (e.key === "Enter") input.blur();
        });

        const remove = el("button", "btn quiet");
        remove.type = "button";
        remove.textContent = "Entfernen";
        remove.setAttribute("aria-label", `${device.name} entfernen`);
        twoStep(remove, "Wirklich entfernen?", () => change("/api/ble/remove", { id: device.id }, remove));

        const state = el("span", "device-state");
        li.append(led, name, remove, state);
        bleRows.set(device.id, { li, state });
        return li;
      })
    );
  }

  function setField(field, addr, placeholder) {
    field.input.placeholder = placeholder;
    // Nicht überschreiben, was gerade getippt wird oder noch falsch im Feld steht.
    if (document.activeElement === field.input || field.input.getAttribute("aria-invalid")) return;
    field.input.value = formatAddress(addr);
  }

  function buildRow(ch) {
    const li = el("li", "lamp");
    const lens = el("span", "lens");
    lens.setAttribute("aria-hidden", "true");
    const name = el("span", "lamp-name");
    name.textContent = ch.name;
    if (ch.leds) {
      const leds = el("small");
      leds.textContent = `${ch.leds} ${ch.leds === 1 ? "LED" : "LEDs"}`;
      name.append(leds);
    }
    const addrs = el("div", "addrs");
    const dim = buildField(ch, "dim", "Dimmer", 1);
    const rgb = buildField(ch, "rgb", "RGB", 3);
    const shutter = buildField(ch, "shutter", "Shutter", 1);
    addrs.append(dim.root, rgb.root, shutter.root);
    const blink = el("button", "btn quiet");
    blink.type = "button";
    blink.textContent = "Blinken";
    blink.setAttribute("aria-label", `${ch.name} blinken lassen`);
    blink.addEventListener("click", async () => {
      blink.disabled = true;
      try {
        await call("/api/identify", { key: ch.key });
      } catch (err) {
        toast(err.message);
      }
      setTimeout(() => (blink.disabled = false), 1800);
    });
    li.append(lens, name, addrs, blink);
    return { li, lens, dim, rgb, shutter };
  }

  function buildField(ch, kind, label, footprint) {
    const root = el("label", "addr " + kind);
    const caption = el("span", "addr-label");
    caption.textContent = label;
    const line = el("span", "addr-line");
    const input = el("input", "addr-input");
    input.type = "text";
    input.inputMode = "decimal";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.setAttribute("aria-label", `${label}-Adresse für ${ch.name}`);
    const span = el("span", "addr-span");
    const val = el("output", "val");
    const error = el("span", "field-error");
    error.setAttribute("aria-live", "polite");
    line.append(input, span, val);
    root.append(caption, line, error);

    input.addEventListener("focus", () => input.select());
    input.addEventListener("change", () => commit(ch.key, kind, footprint, input, error));
    input.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      e.preventDefault();
      // Enter übernimmt und springt in dieselbe Spalte der nächsten Lampe.
      const keys = [...rows.keys()];
      const next = rows.get(keys[keys.indexOf(ch.key) + 1]);
      if (next) next[kind].input.focus();
      else input.blur();
    });
    return { root, input, span, val, error };
  }

  async function commit(key, kind, footprint, input, error) {
    let addr;
    try {
      addr = parseAddress(input.value, footprint);
    } catch (err) {
      error.textContent = err.message;
      input.setAttribute("aria-invalid", "true");
      return;
    }
    error.textContent = "";
    input.removeAttribute("aria-invalid");
    try {
      apply(await call("/api/patch", { key, [kind]: addr }));
    } catch (err) {
      error.textContent = err.message;
    }
  }

  /** Füllt mit Ziffernleerzeichen auf drei Stellen auf, damit die Werte in Spalten stehen. */
  const pad3 = (n) => String(n).padStart(3, "\u2007");

  /** Bildschirmfarbe für einen Lampenwert. Die Kurve hebt dunkle Werte an, wie das Auge sie an der Lampe sieht. */
  function lensColor(v) {
    const k = v[0] / 255;
    const enc = (x) => Math.round(255 * Math.pow((x * k) / 255, 1 / 2.2));
    return `rgb(${enc(v[1])}, ${enc(v[2])}, ${enc(v[3])})`;
  }

  function renderLive() {
    const { hue, sacn } = S.status;

    // Kopfzeile: sACN
    const patched = sacn.universes.filter((u) => u.patched);
    const active = patched.filter((u) => u.active);
    let state, text;
    if (sacn.error) {
      state = "error";
      text = sacn.error;
    } else if (patched.length === 0) {
      state = "off";
      text = "Noch kein Universum gepatcht";
    } else if (active.length === 0) {
      state = "idle";
      text = `Kein Signal auf Universum ${patched.map((u) => u.universe).join(", ")}`;
    } else if (patched.length === 1) {
      state = "ok";
      const fps = Math.max(...active[0].sources.map((s) => s.fps));
      text = `Universum ${active[0].universe}, ${fps} Pakete/s`;
    } else {
      state = active.length === patched.length ? "ok" : "busy";
      text = `${active.length} von ${patched.length} Universen mit Signal`;
    }
    setSignal($("sig-sacn"), state, text);
    setSignal($("sig-hue"), hue.state, hue.text);
    const wled = S.status.wled;
    $("sig-wled").hidden = !wled;
    if (wled) setSignal($("sig-wled"), wled.state, wled.text);
    const ble = S.status.ble;
    $("sig-ble").hidden = !ble;
    if (ble) setSignal($("sig-ble"), ble.state, ble.text);
    renderHaNote();
    for (const [id, row] of bleRows) {
      const s = (S.status.bleStates || {})[id] || { state: "off", text: "" };
      row.li.dataset.state = s.state;
      if (row.state.textContent !== s.text) row.state.textContent = s.text;
    }
    for (const [id, led] of deviceLeds) {
      const online = (S.status.wledOnline || {})[id];
      led.parentElement.dataset.state = online === true ? "ok" : online === false ? "error" : "off";
      led.title = online === true ? "erreichbar" : online === false ? "nicht erreichbar" : "";
    }
    document.body.dataset.hue = hue.state;

    // Lampenzeilen
    for (const [key, row] of rows) {
      const v = S.live[key];
      const p = S.patch[key] || {};
      if (v) row.lens.style.setProperty("--c", lensColor(v));
      else row.lens.style.removeProperty("--c");
      row.dim.val.textContent = v && p.dim ? `${pad3(Math.round(v[0] / 2.55))} %` : "";
      row.rgb.val.textContent = v && p.rgb ? `${pad3(v[1])} ${pad3(v[2])} ${pad3(v[3])}` : "";
      row.shutter.val.textContent = v && p.shutter ? (v[4] > 0 ? `${String(v[4]).replace(".", ",")} Hz` : "offen") : "";
    }

    // sACN-Eingang
    $("sacn-error").hidden = !sacn.error;
    $("sacn-error").textContent = sacn.error || "";
    const html = sacn.universes
      .map((u) => {
        const lines = u.sources.map(
          (s) => `<span>${esc(s.name || "Ohne Namen")} (${esc(s.ip)}), Priorität ${s.priority}, ${s.fps} Pakete/s</span>`
        );
        if (!u.active) lines.push("<span>Kein Signal</span>");
        if (!u.patched) lines.push('<span class="u-note">Auf diesem Universum ist nichts gepatcht.</span>');
        if (u.sources.length > 1) {
          lines.push('<span class="u-note">Es gilt die höchste Priorität, bei Gleichstand der höhere Wert.</span>');
        }
        const led = u.active ? (u.patched ? "ok" : "idle") : "off";
        return `<li data-state="${led}"><span class="led" aria-hidden="true"></span><span class="u-name">Universum ${u.universe}</span><span class="u-info">${lines.join("")}</span></li>`;
      })
      .join("");
    if (html !== universesHtml) {
      universesHtml = html;
      $("universes").innerHTML = html;
    }
    $("sacn-empty").hidden = sacn.universes.length > 0 || Boolean(sacn.error);
  }

  function setSignal(node, state, text) {
    node.dataset.state = state;
    const target = node.querySelector(".sig-text");
    if (target.textContent !== text) target.textContent = text;
  }

  // ------------------------------------------------------------ Bedienung

  $("output").addEventListener("click", () => change("/api/settings", { enabled: !S.settings.enabled }, $("output")));

  $("area").addEventListener("change", (e) => change("/api/area", { id: e.target.value }));
  $("reload").addEventListener("click", () => change("/api/areas/refresh", {}, $("reload")));

  function toggleAuto(open) {
    $("auto").setAttribute("aria-expanded", String(open));
    $("auto-form").hidden = !open;
    if (open) $("auto-start").focus();
  }
  $("auto").addEventListener("click", () => toggleAuto($("auto-form").hidden));

  $("auto-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const layout = $("auto-layout").value;
    const msg = $("auto-msg");
    let start;
    try {
      start = parseAddress($("auto-start").value, { rgb: 3, dimrgb: 4, dimrgbshutter: 5 }[layout]);
      if (!start) throw new Error("Gib eine Startadresse an.");
    } catch (err) {
      msg.textContent = err.message;
      return;
    }
    msg.textContent = "";
    try {
      apply(await call("/api/patch/auto", { start, layout, scope: $("scope").value }));
      toggleAuto(false);
    } catch (err) {
      msg.textContent = err.message;
    }
  });

  /**
   * Knopf mit Rückfrage: Der erste Klick fragt nach, der zweite führt aus.
   * Kommt ohne Browser-Dialog aus, denn die erscheinen in eingebetteten
   * Ansichten wie der Home-Assistant-App nicht überall.
   */
  function twoStep(button, question, action) {
    const label = button.textContent;
    let timer = null;
    const reset = () => {
      clearTimeout(timer);
      delete button.dataset.armed;
      button.textContent = label;
    };
    button.addEventListener("click", () => {
      if (button.dataset.armed) {
        reset();
        action();
        return;
      }
      button.dataset.armed = "1";
      button.textContent = question;
      timer = setTimeout(reset, 4000);
    });
    button.addEventListener("blur", reset);
  }

  twoStep($("clear"), "Wirklich leeren?", () => change("/api/patch/clear", { scope: $("scope").value }, $("clear")));

  // ------------------------------------------------- Patch aus grandMA3

  $("mvr-pick").addEventListener("click", () => $("mvr-file").click());

  $("mvr-file").addEventListener("change", async () => {
    const input = $("mvr-file");
    const file = input.files && input.files[0];
    if (!file) return;
    const msg = $("mvr-msg");
    const button = $("mvr-pick");
    msg.textContent = "";
    button.disabled = true;
    try {
      // Gelesen wird hier im Browser; zum Gerät gehen nur Fixtures und Adressen.
      const result = await Mvr.readMvr(Mvr.fromFile(file));
      if (result.fixtures.length === 0) throw new Error("In der Datei steht kein Fixture.");
      apply(await call("/api/mvr/load", { file: file.name, provider: result.provider, fixtures: result.fixtures }));
    } catch (err) {
      msg.textContent =
        err.code === "not_zip" && /\.xml$/i.test(file.name)
          ? "Das ist der XML-Export. Wähl in grandMA3 im Export-Fenster den Dateityp MVR."
          : err.code === "not_zip"
            ? "Das ist keine MVR-Datei. Wähl die Datei aus dem Patch-Export von grandMA3, Dateityp MVR."
            : err.message;
    }
    button.disabled = false;
    input.value = ""; // dieselbe Datei lässt sich so noch einmal wählen
  });

  $("mvr-apply").addEventListener("click", () => change("/api/mvr/apply", { scope: $("mvr-scope").value }));
  $("mvr-scope").addEventListener("change", () => renderMatch());

  function toggleSeq(open) {
    $("mvr-seq").setAttribute("aria-expanded", String(open));
    $("mvr-seq-form").hidden = !open;
    $("mvr-seq-msg").textContent = "";
    if (open) $("mvr-seq-start").focus();
  }
  $("mvr-seq").addEventListener("click", () => toggleSeq($("mvr-seq-form").hidden));
  $("mvr-seq-start").addEventListener("focus", () => $("mvr-seq-start").select());

  /** Vergibt oder leert die IDs einer Liste. Was in einzelnen Feldern falsch stand, ist damit überholt. */
  async function setIds(body) {
    const state = await call("/api/mvr/ids", body);
    for (const row of matchRows.values()) {
      row.input.removeAttribute("aria-invalid");
      row.error.textContent = "";
    }
    apply(state);
  }

  $("mvr-seq-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      await setIds({ scope: $("mvr-scope").value, start: $("mvr-seq-start").value });
      toggleSeq(false);
    } catch (err) {
      $("mvr-seq-msg").textContent = err.message;
    }
  });
  twoStep($("mvr-seq-clear"), "Wirklich leeren?", async () => {
    try {
      await setIds({ scope: $("mvr-scope").value });
      toggleSeq(false);
    } catch (err) {
      $("mvr-seq-msg").textContent = err.message;
    }
  });

  $("mvr-list").addEventListener("click", () => toggleExport($("mvr-fixtures").hidden));
  // Verlässt jemand die Felder der Typenliste, zeigt sie wieder den gespeicherten Stand.
  $("mvr-types-list").addEventListener("focusout", () => {
    setTimeout(() => {
      if (S.mvr) renderTypes(S.mvr.types);
    }, 0);
  });
  $("mvr-types-toggle").addEventListener("click", () => {
    const open = $("mvr-types").hidden;
    $("mvr-types").hidden = !open;
    $("mvr-types-toggle").setAttribute("aria-expanded", String(open));
  });
  twoStep($("mvr-remove"), "Wirklich entfernen?", () => change("/api/mvr/remove", {}, $("mvr-remove")));

  for (const id of ["mode-auto", "mode-always"]) {
    $(id).addEventListener("change", (e) => change("/api/settings", { mode: e.target.value }));
  }
  $("release").addEventListener("change", (e) => change("/api/settings", { releaseSeconds: Number(e.target.value) }));

  // Zahlenfelder beim Antippen markieren, damit der neue Wert den alten ersetzt.
  for (const input of document.querySelectorAll(".num")) {
    input.addEventListener("focus", () => input.select());
  }

  for (const [id, changed] of STROBE_FIELDS) {
    $(id).addEventListener("change", async () => {
      const strobe = {};
      for (const [fieldId, field] of STROBE_FIELDS) strobe[field] = Number($(fieldId).value);
      // Kreuzt ein Wert seinen Partner, zieht der Partner mit. So lässt sich der
      // Bereich in beliebiger Reihenfolge verschieben.
      if (strobe.from > strobe.to) strobe[changed === "from" ? "to" : "from"] = strobe[changed === "from" ? "from" : "to"];
      if (strobe.minHz > strobe.maxHz) strobe[changed === "minHz" ? "maxHz" : "minHz"] = strobe[changed === "minHz" ? "minHz" : "maxHz"];
      // Lehnt das Gerät die Werte ab, wieder die gültigen anzeigen.
      if (!(await change("/api/settings", { strobe }))) render();
    });
  }

  // Szene nach dem Freigeben
  $("scene").addEventListener("change", async (e) => {
    $("scene-msg").textContent = "";
    e.target.blur(); // gibt die Auswahl für den Neuaufbau frei
    // Lehnt das Gerät die Wahl ab, wieder anzeigen, was gilt.
    if (!(await change("/api/scene", { id: e.target.value || null }))) render();
  });
  $("scene-reload").addEventListener("click", () => change("/api/scenes/refresh", {}, $("scene-reload")));
  $("scene-test").addEventListener("click", async () => {
    const msg = $("scene-msg");
    msg.textContent = "";
    $("scene-test").disabled = true;
    try {
      await call("/api/scene/test", {});
    } catch (err) {
      msg.textContent = err.message;
    }
    $("scene-test").disabled = !S.scene;
  });

  // Szene aus Home Assistant nach dem Freigeben
  $("ha-scene").addEventListener("change", async (e) => {
    $("ha-scene-msg").textContent = "";
    e.target.blur(); // gibt die Auswahl für den Neuaufbau frei
    if (!(await change("/api/ha/scene", { id: e.target.value || null }))) render();
  });
  $("ha-scene-reload").addEventListener("click", async () => {
    const msg = $("ha-scene-msg");
    msg.textContent = "";
    $("ha-scene-reload").disabled = true;
    try {
      apply(await call("/api/ha/scenes/refresh", {}));
    } catch (err) {
      msg.textContent = err.message;
    }
    $("ha-scene-reload").disabled = false;
  });
  $("ha-scene-test").addEventListener("click", async () => {
    const msg = $("ha-scene-msg");
    msg.textContent = "";
    $("ha-scene-test").disabled = true;
    try {
      await call("/api/ha/scene/test", {});
    } catch (err) {
      msg.textContent = err.message;
    }
    $("ha-scene-test").disabled = !(S.ha && S.ha.scene);
  });

  twoStep($("unpair"), "Wirklich trennen?", () => change("/api/bridge/unpair", {}, $("unpair")));

  // ------------------------------------------------------------------ WLED

  async function addDevice(ip) {
    const msg = $("wled-msg");
    msg.textContent = "";
    if (!ip) {
      msg.textContent = "Trag zuerst die IP-Adresse des WLED-Geräts ein.";
      $("wled-ip").focus();
      return;
    }
    $("wled-add").disabled = true;
    try {
      apply(await call("/api/wled/add", { ip }));
      $("wled-ip").value = "";
      $("wled-found").replaceChildren();
    } catch (err) {
      msg.textContent = err.message;
    }
    $("wled-add").disabled = false;
  }

  $("wled-add").addEventListener("click", () => addDevice($("wled-ip").value.trim()));
  $("wled-ip").addEventListener("keydown", (e) => {
    if (e.key === "Enter") addDevice($("wled-ip").value.trim());
  });

  $("wled-discover").addEventListener("click", async () => {
    const button = $("wled-discover");
    const found = $("wled-found");
    button.disabled = true;
    button.textContent = "Suche …";
    $("wled-msg").textContent = "";
    try {
      const { devices } = await call("/api/wled/discover", {});
      found.replaceChildren();
      if (devices.length === 0) {
        const p = el("p", "hint");
        p.textContent = "Kein weiteres WLED-Gerät gefunden. Trag die IP-Adresse von Hand ein.";
        found.append(p);
      }
      for (const d of devices) {
        const pick = el("button", "btn");
        pick.type = "button";
        pick.textContent = `${d.name}, ${d.ip}, ${d.count} LEDs`;
        pick.addEventListener("click", () => addDevice(d.ip));
        found.append(pick);
      }
    } catch (err) {
      $("wled-msg").textContent = err.message;
    }
    button.disabled = false;
    button.textContent = "Im Netzwerk suchen";
  });

  // ------------------------------------------------------------- Bluetooth

  async function addBle(address, name) {
    const msg = $("ble-msg");
    msg.textContent = "";
    if (!address) {
      msg.textContent = "Trag zuerst die Bluetooth-Adresse der Lampe ein, oder such in der Nähe.";
      $("ble-address").focus();
      return;
    }
    try {
      apply(await call("/api/ble/add", { address, name }));
      $("ble-address").value = "";
      $("ble-found").replaceChildren();
    } catch (err) {
      msg.textContent = err.message;
    }
  }

  $("ble-add").addEventListener("click", () => addBle($("ble-address").value.trim()));
  $("ble-address").addEventListener("keydown", (e) => {
    if (e.key === "Enter") addBle($("ble-address").value.trim());
  });

  $("ble-scan").addEventListener("click", async () => {
    const button = $("ble-scan");
    const found = $("ble-found");
    button.disabled = true;
    button.textContent = "Suche läuft …";
    $("ble-msg").textContent = "";
    found.replaceChildren();
    try {
      const { lamps, others } = await call("/api/ble/scan", {});
      if (lamps.length === 0) {
        const p = el("p", "hint");
        p.textContent =
          "Keine neue Lampe gefunden. Ist sie eingeschaltet und nicht gerade mit einer App oder Fernbedienung verbunden?" +
          (others ? ` In Reichweite ${others === 1 ? "ist ein anderes Bluetooth-Gerät" : `sind ${others} andere Bluetooth-Geräte`}.` : "");
        found.append(p);
      }
      for (const lamp of lamps) {
        const pick = el("button", "btn");
        pick.type = "button";
        pick.textContent = `${lamp.name} hinzufügen`;
        pick.title = lamp.rssi === null ? lamp.address : `${lamp.address}, Empfang ${lamp.rssi} dBm`;
        pick.addEventListener("click", () => addBle(lamp.address, lamp.name));
        found.append(pick);
      }
    } catch (err) {
      $("ble-msg").textContent = err.message;
    }
    button.disabled = false;
    button.textContent = "In der Nähe suchen";
  });

  // -------------------------------------------------------------- Projekte

  function closeProjectForm() {
    projectMode = null;
    $("project-msg").textContent = "";
    $("project-form").hidden = true;
    $("project-new").setAttribute("aria-expanded", "false");
    $("project-rename").setAttribute("aria-expanded", "false");
  }

  function openProjectForm(mode) {
    if (projectMode === mode) return closeProjectForm();
    const current = S.projects.find((p) => p.id === S.projectId);
    projectMode = mode;
    $("project-form").hidden = false;
    $("project-new").setAttribute("aria-expanded", String(mode === "new"));
    $("project-rename").setAttribute("aria-expanded", String(mode === "rename"));
    $("project-copy-row").hidden = mode !== "new";
    $("project-copy").checked = false;
    $("project-copy-text").textContent = `Patch und Fixture-IDs aus „${current.name}“ übernehmen`;
    $("project-submit").textContent = mode === "new" ? "Projekt anlegen" : "Umbenennen";
    $("project-name").value = mode === "rename" ? current.name : "";
    $("project-msg").textContent = "";
    $("project-name").focus();
    $("project-name").select(); // beim Umbenennen ersetzt Tippen den alten Namen
  }

  $("project-new").addEventListener("click", () => openProjectForm("new"));
  $("project-rename").addEventListener("click", () => openProjectForm("rename"));

  $("project-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const name = $("project-name").value;
    try {
      apply(
        projectMode === "new"
          ? await call("/api/project/create", { name, copy: $("project-copy").checked })
          : await call("/api/project/rename", { id: S.projectId, name })
      );
      closeProjectForm();
    } catch (err) {
      $("project-msg").textContent = err.message;
    }
  });

  $("project-select").addEventListener("change", (e) => {
    closeProjectForm();
    change("/api/project/select", { id: e.target.value });
  });

  twoStep($("project-delete"), "Wirklich löschen?", () => {
    closeProjectForm();
    change("/api/project/delete", { id: S.projectId }, $("project-delete"));
  });

  // -------------------------------------------------------------- Kopplung

  $("discover").addEventListener("click", async () => {
    const button = $("discover");
    const found = $("found");
    button.disabled = true;
    button.textContent = "Suche …";
    try {
      const { bridges } = await call("/api/bridge/discover", {});
      found.replaceChildren();
      if (bridges.length === 0) {
        const p = el("p", "hint");
        p.textContent =
          "Keine Bridge gefunden. Trag die IP-Adresse von Hand ein. Sie steht in der Hue-App in den Einstellungen der Bridge.";
        found.append(p);
      }
      for (const b of bridges) {
        const pick = el("button", "btn");
        pick.type = "button";
        pick.textContent = `${b.name}, ${b.ip}`;
        pick.addEventListener("click", () => ($("bridge-ip").value = b.ip));
        found.append(pick);
      }
      if (bridges.length === 1) $("bridge-ip").value = bridges[0].ip;
    } catch (err) {
      toast(err.message);
    }
    button.disabled = false;
    button.textContent = "Im Netzwerk suchen";
  });

  $("pair").addEventListener("click", () => {
    const ip = $("bridge-ip").value.trim();
    const msg = $("pair-msg");
    const button = $("pair");
    if (!ip) {
      msg.textContent = "Trag zuerst die IP-Adresse der Bridge ein.";
      $("bridge-ip").focus();
      return;
    }
    clearTimeout(pairTimer);
    button.disabled = true;
    const deadline = Date.now() + 30000;

    // Die Bridge koppelt nur kurz nach dem Tastendruck. Deshalb eine halbe Minute lang immer wieder versuchen.
    const attempt = async () => {
      try {
        const state = await call("/api/bridge/pair", { ip });
        msg.textContent = "";
        button.disabled = false;
        apply(state);
      } catch (err) {
        const left = Math.ceil((deadline - Date.now()) / 1000);
        if (err.code === "link_button" && left > 0) {
          msg.textContent = `Warte auf die Taste an der Bridge. Noch ${left} Sekunden.`;
          pairTimer = setTimeout(attempt, 2000);
        } else {
          msg.textContent =
            err.code === "link_button"
              ? "Die Taste wurde nicht gedrückt. Drück sie und tipp noch einmal auf „Koppeln“."
              : err.message;
          button.disabled = false;
        }
      }
    };
    attempt();
  });

  // ----------------------------------------------------------------- Start

  refresh().then(() => {
    if (!S) $("offline").hidden = false;
    listen();
  });
})();
