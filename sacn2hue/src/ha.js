"use strict";
// Home Assistant: Szenen lesen und auslösen.
//
// Als Home-Assistant-App benutzt sacn2hue den Zugang, den der Supervisor der
// App gibt (homeassistant_api in config.yaml). Läuft sacn2hue woanders, etwa
// auf einem Pi, nennen die Umgebungsvariablen HA_URL und HA_TOKEN die Adresse
// von Home Assistant und ein langlebiges Zugriffstoken.

const http = require("http");
const https = require("https");

class HaError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// Vorlage, die Home Assistant auswertet: je Szene eine Zeile „Kennung<Tab>Name“.
const SCENES_TEMPLATE = "{% for s in states.scene %}{{ s.entity_id }}\t{{ s.name }}\n{% endfor %}";

/** Wo Home Assistant zu erreichen ist, oder null, wenn kein Zugang eingerichtet ist. */
function connection(env = process.env) {
  if (env.SUPERVISOR_TOKEN) return { base: "http://supervisor/core/api", token: env.SUPERVISOR_TOKEN };
  if (env.HA_URL && env.HA_TOKEN) return { base: String(env.HA_URL).replace(/\/+$/, "") + "/api", token: env.HA_TOKEN };
  return null;
}

function request({ base, token }, path, body, timeout = 8000) {
  const method = body === undefined ? "GET" : "POST";
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(base + path);
    } catch (_) {
      return reject(new HaError("bad_url", "Die Adresse von Home Assistant ist nicht lesbar."));
    }
    const payload = method === "POST" ? Buffer.from(JSON.stringify(body)) : null;
    const lib = url.protocol === "https:" ? https : http;
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    if (payload) headers["Content-Length"] = payload.length;
    const req = lib.request(
      url,
      { method, timeout, headers },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          if (res.statusCode === 401 || res.statusCode === 403) {
            return reject(new HaError("unauthorized", "Home Assistant lehnt den Zugriff ab."));
          }
          if (res.statusCode >= 400) {
            return reject(new HaError("ha", `Home Assistant meldet einen Fehler (HTTP ${res.statusCode}).`));
          }
          resolve(text);
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", (err) => reject(new HaError("unreachable", `Home Assistant ist nicht erreichbar (${err.code || err.message}).`)));
    req.end(payload || undefined);
  });
}

/** Liest die Szenen aus der Liste aller Zustände: der Weg, falls die Vorlage nicht geht. */
function scenesFromStates(text) {
  let states;
  try {
    states = JSON.parse(text);
  } catch (_) {
    throw new HaError("ha", "Home Assistant antwortet mit etwas, das sich nicht lesen lässt.");
  }
  return (Array.isArray(states) ? states : [])
    .filter((s) => s && /^scene\.[a-z0-9_]+$/.test(s.entity_id))
    .map((s) => ({ id: s.entity_id, name: String((s.attributes && s.attributes.friendly_name) || s.entity_id).trim(), group: "" }))
    .sort((a, b) => a.name.localeCompare(b.name, "de"));
}

/** Liest die Antwort auf SCENES_TEMPLATE. */
function parseScenes(text) {
  return String(text)
    .split("\n")
    .map((line) => {
      const [id, ...name] = line.trim().split("\t");
      return /^scene\.[a-z0-9_]+$/.test(id) ? { id, name: name.join(" ").trim() || id, group: "" } : null;
    })
    .filter(Boolean)
    .sort((a, b) => a.name.localeCompare(b.name, "de"));
}

/**
 * Zugang zu Home Assistant, oder null, wenn keiner eingerichtet ist.
 * @returns {null|{getScenes:Function, recallScene:Function}}
 */
function createHa(env = process.env) {
  const target = connection(env);
  if (!target) return null;
  return {
    /** @returns {Promise<{id:string,name:string,group:string}[]>} */
    getScenes: async () => {
      try {
        return parseScenes(await request(target, "/template", { template: SCENES_TEMPLATE }));
      } catch (err) {
        // Nimmt Home Assistant die Vorlage nicht an, steht dasselbe in den Zuständen.
        if (err.code !== "ha") throw err;
        return scenesFromStates(await request(target, "/states", undefined, 15000));
      }
    },
    /** Löst eine Szene aus, so wie ein Tipp darauf in Home Assistant. */
    recallScene: async (id) => {
      await request(target, "/services/scene/turn_on", { entity_id: id });
    },
  };
}

module.exports = { createHa, connection, parseScenes, scenesFromStates, HaError, SCENES_TEMPLATE };
