// sacn2hue – Oberfläche. Kein Framework, kein Build-Schritt.
(() => {
  "use strict";

  const { parseAddress, formatAddress } = window.Address;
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
    // eine gekoppelte Bridge oder ein WLED-Gerät.
    const usable = paired || S.wled.length > 0;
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
    renderDevices();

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

  /** Auswahl, worauf sich „Fortlaufend patchen“ und „Patch leeren“ beziehen. */
  function renderScope() {
    const groups = S.fixtures.filter((g) => g.items.length > 0);
    const signature = groups.map((g) => g.id + "=" + g.title).join("|");
    const select = $("scope");
    if (signature !== scopeShown) {
      scopeShown = signature;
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
    $("scope-wrap").hidden = groups.length < 2;
    if (groups.length < 2) select.value = "all";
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
    li.append(led, name, remove, split, error);
    return li;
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
    $("project-copy-text").textContent = `Patch aus „${current.name}“ übernehmen`;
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
