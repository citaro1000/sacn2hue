"use strict";
// Prüft, was beim Betrieb als Home-Assistant-App zusammenpassen muss.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { Config } = require("../src/config");
const { createServer } = require("../src/web");

const root = path.join(__dirname, "..");
const read = (name) => fs.readFileSync(path.join(root, name), "utf8");

test("Versionsnummer steht überall gleich", () => {
  const version = require("../package.json").version;
  assert.equal(require("../package-lock.json").version, version);
  assert.equal(/^version: "(.+)"$/m.exec(read("config.yaml"))[1], version, "config.yaml");
  assert.equal(/^RUN echo "(.+)" > \/app\/VERSION$/m.exec(read("Dockerfile"))[1], version, "Versionsstempel im Dockerfile");
  assert.ok(read("CHANGELOG.md").includes(`## ${version}`), "Eintrag im CHANGELOG");
});

test("die App-Beschreibung verlangt die Zugriffe, die das Programm braucht", () => {
  const config = read("config.yaml");
  // sACN per Multicast, Bluetooth über den D-Bus, Szenen aus Home Assistant
  for (const key of ["host_network", "host_dbus", "homeassistant_api"]) {
    assert.match(config, new RegExp(`^${key}: true$`, "m"), key);
  }
});

test("die Lizenz liegt der App bei und ist überall dieselbe", () => {
  const license = read("LICENSE");
  // Commons Clause mit ausgefüllten Angaben, danach die MIT-Lizenz
  assert.match(license, /^“Commons Clause” License Condition v1\.0\n/);
  assert.match(license, /\nSoftware: sacn2hue\n\nLicense: MIT\n\nLicensor: (.+)\n/);
  const licensor = /\nLicensor: (.+)\n/.exec(license)[1];
  assert.ok(license.includes(`\nMIT License\n\nCopyright (c) 2026 ${licensor}\n`), "Rechteinhaber stimmt in beiden Teilen überein");
  assert.ok(!/\[|<year>|<copyright holders>/.test(license), "keine Platzhalter mehr");
  // dieselbe Datei im Repository, im Abbild und auf dem Pi
  assert.equal(fs.readFileSync(path.join(root, "..", "LICENSE"), "utf8"), license);
  assert.match(read("Dockerfile"), /^COPY LICENSE /m);
  assert.match(read("install.sh"), /cp "\$SRC\/LICENSE" "\$APP\/"/);
  assert.equal(JSON.parse(read("package.json")).license, "SEE LICENSE IN LICENSE");
  assert.equal(JSON.parse(read("package-lock.json")).packages[""].license, "SEE LICENSE IN LICENSE");
});

test("Port der Oberfläche stimmt zwischen App-Beschreibung und Dockerfile überein", () => {
  const ingressPort = /^ingress_port: (\d+)$/m.exec(read("config.yaml"))[1];
  const port = /PORT=(\d+)/.exec(read("Dockerfile"))[1];
  assert.equal(port, ingressPort);
  assert.ok(read("translations/de.yaml").includes(`:${port}`));
});

test("im App-Ordner heißt nur die App-Beschreibung config.*", () => {
  // Home Assistant durchsucht den Ordner nach Dateien dieses Namens.
  const found = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === "data") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/^config\.(json|ya?ml)$/.test(entry.name)) found.push(path.relative(root, full));
    }
  };
  walk(root);
  assert.deepEqual(found, ["config.yaml"]);
});

test("alte Einstellungsdatei config.json wird übernommen und umbenannt", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sacn2hue-test-"));
  try {
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ areaId: "alt", settings: { mode: "always" } }));
    const config = new Config(dir).load();
    assert.equal(config.data.areaId, "alt");
    assert.equal(config.data.settings.mode, "always");
    assert.equal(config.data.settings.strobe.to, 255); // fehlende Werte kommen aus der Vorgabe
    assert.deepEqual(fs.readdirSync(dir), ["sacn2hue.json"]);
    config.data.areaId = "neu";
    config.saveNow();
    assert.equal(new Config(dir).load().data.areaId, "neu");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function serve(allowFrom) {
  const config = { rev: 1, data: { bridge: null, areas: [], areaId: null, patch: {}, settings: {} } };
  const engine = { live: {}, status: () => ({ hue: { state: "off", text: "" }, sacn: { universes: [] } }) };
  const server = createServer({ config, engine, stream: {}, api: {}, publicDir: path.join(root, "public"), version: "test", allowFrom });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

function get(server, urlPath) {
  return new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port: server.address().port, path: urlPath }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode, body }));
    }).on("error", reject);
  });
}

test("mit Zugriffsbeschränkung antwortet der Server nur erlaubten Absendern", async () => {
  const closed = await serve(["172.30.32.2"]);
  try {
    for (const urlPath of ["/", "/api/state", "/api/live", "/app.js"]) {
      const res = await get(closed, urlPath);
      assert.equal(res.status, 403, urlPath);
      assert.match(res.body, /nur über Home Assistant/);
      assert.match(res.body, /127\.0\.0\.1/); // nennt den Absender für die Fehlersuche
    }
  } finally {
    closed.close();
  }

  const open = await serve(["172.30.32.2", "127.0.0.1"]);
  try {
    assert.equal((await get(open, "/")).status, 200);
    const live = await get(open, "/api/live");
    assert.equal(live.status, 200);
    assert.deepEqual(Object.keys(JSON.parse(live.body)).sort(), ["live", "rev", "status"]);
  } finally {
    open.close();
  }
});

test("ohne Beschränkung ist die Oberfläche offen, die Seite nutzt relative Adressen", async () => {
  const server = await serve([]);
  try {
    assert.equal((await get(server, "/api/live")).status, 200);
    const html = (await get(server, "/")).body;
    // Hinter dem Ingress liegt die Seite unter einem Unterpfad: nichts darf mit "/" beginnen.
    const absolute = [...html.matchAll(/(?:src|href)="(\/[^"]*)"/g)].map((m) => m[1]);
    assert.deepEqual(absolute, []);
    const app = (await get(server, "/app.js")).body;
    assert.ok(!/new EventSource\("\//.test(app), "Ereignisstrom mit absoluter Adresse");
    const css = (await get(server, "/style.css")).body;
    assert.ok(!/url\("\//.test(css), "Schrift mit absoluter Adresse");
  } finally {
    server.close();
  }
});
