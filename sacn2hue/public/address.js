// DMX-Adressen lesen und schreiben. Läuft im Browser und in Node.
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.Address = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const MAX_UNIVERSE = 63999;

  /**
   * Liest eine Adresse wie "1.101", "1/101", "2 17" oder "101".
   * Eine einzelne Zahl bis 512 meint Universum 1, darüber wird absolut
   * gezählt (513 = 2.001).
   * @param {string} text
   * @param {number} footprint Anzahl belegter Kanäle (1 für Dimmer, 3 für RGB)
   * @returns {{u:number,a:number}|null} null bei leerem Text
   */
  function parseAddress(text, footprint) {
    footprint = footprint || 1;
    const s = String(text == null ? "" : text).trim();
    if (s === "") return null;

    let u, a;
    let m = /^(\d{1,5})\s*[.\/:,;\s]\s*(\d{1,3})$/.exec(s);
    if (m) {
      u = Number(m[1]);
      a = Number(m[2]);
    } else if ((m = /^(\d{1,8})$/.exec(s))) {
      const n = Number(m[1]);
      if (n < 1) throw new Error("Kanäle beginnen bei 1.");
      u = Math.floor((n - 1) / 512) + 1;
      a = ((n - 1) % 512) + 1;
    } else {
      throw new Error("Nicht lesbar. Schreib Universum.Kanal, zum Beispiel 1.101.");
    }
    return checkAddress({ u, a }, footprint);
  }

  /** Prüft Wertebereiche und gibt eine saubere Kopie zurück. */
  function checkAddress(addr, footprint) {
    footprint = footprint || 1;
    if (!addr || !Number.isInteger(addr.u) || !Number.isInteger(addr.a)) {
      throw new Error("Adresse braucht Universum und Kanal als ganze Zahlen.");
    }
    if (addr.u < 1 || addr.u > MAX_UNIVERSE) {
      throw new Error("Universum muss zwischen 1 und " + MAX_UNIVERSE + " liegen.");
    }
    if (addr.a < 1 || addr.a > 512) {
      throw new Error("Kanal muss zwischen 1 und 512 liegen.");
    }
    if (addr.a + footprint - 1 > 512) {
      throw new Error(
        footprint + " Kanäle passen ab " + addr.a + " nicht mehr ins Universum. Höchster Startkanal: " +
          (513 - footprint) + "."
      );
    }
    return { u: addr.u, a: addr.a };
  }

  function pad(n) {
    return String(n).padStart(3, "0");
  }

  function formatAddress(addr) {
    return addr ? addr.u + "." + pad(addr.a) : "";
  }

  /** Letzter belegter Kanal als Text, z. B. "1.104". */
  function formatEnd(addr, footprint) {
    return addr ? addr.u + "." + pad(addr.a + footprint - 1) : "";
  }

  /**
   * Nächste freie Adresse hinter einem Gerät. Springt ins nächste Universum,
   * wenn das folgende Gerät nicht mehr hineinpasst.
   */
  function nextAddress(addr, used, nextFootprint) {
    let u = addr.u;
    let a = addr.a + used;
    if (a + nextFootprint - 1 > 512) {
      u += 1;
      a = 1;
    }
    return { u, a };
  }

  return { parseAddress, checkAddress, formatAddress, formatEnd, nextAddress, MAX_UNIVERSE };
});
