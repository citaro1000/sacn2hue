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

    $("pairing").hidden = paired;
    $("patch").hidden = !paired;
    $("bridge").hidden = !paired;
    if (paired) $("bridge-info").textContent = `${S.bridge.name}, ${S.bridge.ip}`;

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
    $("patch-body").hidden = !area;

    renderRows(area);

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

  function renderRows(area) {
    const list = $("lamps");
    const signature = area ? area.id + "|" + area.channels.map((c) => c.key + "=" + c.name).join("|") : "";
    if (signature !== rowsFor) {
      rowsFor = signature;
      rows = new Map();
      list.replaceChildren();
      if (area) {
        for (const ch of area.channels) {
          const row = buildRow(ch);
          rows.set(ch.key, row);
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
      apply(await call("/api/patch/auto", { start, layout }));
      toggleAuto(false);
    } catch (err) {
      msg.textContent = err.message;
    }
  });

  $("clear").addEventListener("click", () => {
    const area = currentArea();
    if (area && confirm(`Alle Adressen im Bereich „${area.name}“ löschen?`)) change("/api/patch/clear", {}, $("clear"));
  });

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

  $("unpair").addEventListener("click", () => {
    if (confirm("Bridge trennen? Der Patch bleibt gespeichert.")) change("/api/bridge/unpair", {}, $("unpair"));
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
