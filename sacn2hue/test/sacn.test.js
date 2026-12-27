"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const dgram = require("node:dgram");
const { SacnReceiver, parsePacket, buildPacket, multicastAddress, SOURCE_TIMEOUT_MS } = require("../src/sacn");

const cid = (n) => Buffer.alloc(16, n);
const slots = (...values) => {
  const s = new Uint8Array(512);
  s.set(values);
  return s;
};

test("Paket bauen und wieder lesen", () => {
  const buf = buildPacket({ universe: 7, slots: slots(1, 2, 3), name: "Pult", priority: 150, sequence: 9, cid: cid(1) });
  assert.equal(buf.length, 638);
  const p = parsePacket(buf);
  assert.equal(p.universe, 7);
  assert.equal(p.name, "Pult");
  assert.equal(p.priority, 150);
  assert.equal(p.sequence, 9);
  assert.equal(p.startCode, 0);
  assert.equal(p.slots.length, 512);
  assert.deepEqual([...p.slots.subarray(0, 4)], [1, 2, 3, 0]);
});

test("fremde und kaputte Pakete werden verworfen", () => {
  assert.equal(parsePacket(Buffer.alloc(10)), null);
  assert.equal(parsePacket(Buffer.alloc(638)), null);
  const buf = buildPacket({ universe: 1, slots: slots(), cid: cid(1) });
  buf[4] = 0x00; // ACN-Kennung zerstört
  assert.equal(parsePacket(buf), null);
  const cut = buildPacket({ universe: 1, slots: slots(), cid: cid(1) }).subarray(0, 300);
  assert.equal(parsePacket(cut), null); // angekündigte Länge fehlt
});

test("Multicast-Adresse folgt dem Universum", () => {
  assert.equal(multicastAddress(1), "239.255.0.1");
  assert.equal(multicastAddress(256), "239.255.1.0");
  assert.equal(multicastAddress(63999), "239.255.249.255");
});

function feed(rx, options, ip = "10.0.0.1") {
  rx._onMessage(buildPacket(options), { address: ip });
}

test("höchste Priorität gewinnt, Gleichstand mischt nach HTP", () => {
  const rx = new SacnReceiver();
  assert.equal(rx.getDmx(1), null);

  feed(rx, { universe: 1, slots: slots(10, 200), priority: 100, cid: cid(1), sequence: 1 });
  feed(rx, { universe: 1, slots: slots(50, 20), priority: 100, cid: cid(2), sequence: 1 });
  let d = rx.getDmx(1);
  assert.equal(d.active, true);
  assert.deepEqual([...d.data.subarray(0, 2)], [50, 200]);

  feed(rx, { universe: 1, slots: slots(1, 1), priority: 120, cid: cid(3), sequence: 1 });
  d = rx.getDmx(1);
  assert.deepEqual([...d.data.subarray(0, 2)], [1, 1]);
});

test("ohne Signal bleibt der letzte Stand stehen", () => {
  const rx = new SacnReceiver();
  feed(rx, { universe: 3, slots: slots(77), cid: cid(1), sequence: 1 });
  const now = Date.now();
  assert.equal(rx.getDmx(3, now).active, true);
  const later = rx.getDmx(3, now + SOURCE_TIMEOUT_MS + 100);
  assert.equal(later.active, false);
  assert.equal(later.data[0], 77);
});

test("verspätete Pakete, Vorschau und Abmeldung", () => {
  const rx = new SacnReceiver();
  feed(rx, { universe: 1, slots: slots(10), cid: cid(1), sequence: 10 });
  feed(rx, { universe: 1, slots: slots(99), cid: cid(1), sequence: 8 }); // zu spät
  assert.equal(rx.getDmx(1).data[0], 10);
  feed(rx, { universe: 1, slots: slots(11), cid: cid(1), sequence: 11 });
  assert.equal(rx.getDmx(1).data[0], 11);
  feed(rx, { universe: 1, slots: slots(12), cid: cid(1), sequence: 150 }); // großer Sprung gilt als Neustart der Quelle
  assert.equal(rx.getDmx(1).data[0], 12);

  feed(rx, { universe: 1, slots: slots(200), cid: cid(1), sequence: 151, options: 0x80 }); // Vorschau
  assert.equal(rx.getDmx(1).data[0], 12);

  feed(rx, { universe: 1, slots: slots(0), cid: cid(1), sequence: 152, options: 0x40 }); // Abmeldung
  const d = rx.getDmx(1);
  assert.equal(d.active, false);
  assert.equal(d.data[0], 12);
});

test("kurze Pakete füllen den Rest mit Null", () => {
  const rx = new SacnReceiver();
  feed(rx, { universe: 1, slots: slots(5, 6, 7, 8), cid: cid(1), sequence: 1 });
  feed(rx, { universe: 1, slots: new Uint8Array([9, 9]), cid: cid(1), sequence: 2 });
  assert.deepEqual([...rx.getDmx(1).data.subarray(0, 4)], [9, 9, 0, 0]);
});

test("empfängt echte UDP-Pakete", async () => {
  const rx = new SacnReceiver({ port: 0 });
  rx._open();
  await new Promise((resolve) => rx.socket.once("listening", resolve));
  const port = rx.socket.address().port;
  const tx = dgram.createSocket("udp4");
  const packet = buildPacket({ universe: 5, slots: slots(123), cid: cid(9), sequence: 1, name: "Test" });
  await new Promise((resolve) => tx.send(packet, port, "127.0.0.1", resolve));
  await new Promise((resolve) => setTimeout(resolve, 100));
  tx.close();
  const d = rx.getDmx(5);
  rx.stop();
  assert.ok(d);
  assert.equal(d.data[0], 123);
  rx.setUniverses([5]);
  const status = rx.status();
  assert.equal(status.universes[0].universe, 5);
  assert.equal(status.universes[0].sources[0].name, "Test");
});
