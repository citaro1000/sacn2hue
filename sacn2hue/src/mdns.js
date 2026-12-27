"use strict";
// Gerätesuche im lokalen Netz per mDNS, gerade so viel, wie sacn2hue braucht:
// eine Anfrage nach einem Dienst senden und die Absender der Antworten sammeln.

const dgram = require("dgram");
const os = require("os");

function query(service) {
  const labels = [service, "_tcp", "local"];
  const parts = [Buffer.from([0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0])];
  for (const l of labels) parts.push(Buffer.from([l.length]), Buffer.from(l, "ascii"));
  // PTR-Anfrage. Weil sie nicht von Port 5353 kommt, antworten die Geräte
  // direkt an den Absender (RFC 6762, Abschnitt 6.7).
  parts.push(Buffer.from([0, 0x00, 0x0c, 0x00, 0x01]));
  return Buffer.concat(parts);
}

/**
 * Fragt nach einem Dienst, zum Beispiel "_hue" oder "_wled", und liefert die
 * Adressen der Geräte, die darauf antworten.
 * @param {string} service Name des Dienstes ohne "._tcp.local"
 * @returns {Promise<string[]>}
 */
function mdnsSearch(service, waitMs = 1500) {
  return new Promise((resolve) => {
    const found = new Set();
    const sockets = [];
    const packet = query(service);
    const addresses = [];
    for (const list of Object.values(os.networkInterfaces())) {
      for (const info of list || []) if (info.family === "IPv4" && !info.internal) addresses.push(info.address);
    }

    const onMessage = (msg, rinfo) => {
      const isResponse = msg.length > 12 && (msg[2] & 0x80) !== 0;
      if (isResponse && msg.includes(service)) found.add(rinfo.address);
    };

    for (const address of addresses) {
      const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
      sockets.push(socket);
      socket.on("error", () => {});
      socket.on("message", onMessage);
      socket.bind(0, address, () => {
        try {
          socket.setMulticastInterface(address);
          socket.setMulticastTTL(255);
          socket.send(packet, 5353, "224.0.0.251");
          setTimeout(() => {
            try {
              socket.send(packet, 5353, "224.0.0.251");
            } catch (_) {}
          }, 400);
        } catch (_) {}
      });
    }

    setTimeout(() => {
      for (const s of sockets) {
        try {
          s.close();
        } catch (_) {}
      }
      resolve([...found]);
    }, waitMs);
  });
}

module.exports = { mdnsSearch };
