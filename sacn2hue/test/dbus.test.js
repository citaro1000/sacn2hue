"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { marshal, unmarshal, parseSignature, buildMessage, parseMessage, variant, socketPath, TYPE } = require("../src/dbus");

test("D-Bus: Signaturen zerlegen", () => {
  assert.deepEqual(parseSignature("sa{sv}as").map((t) => t.code), ["s", "a", "a"]);
  assert.equal(parseSignature("a{oa{sa{sv}}}")[0].child.children[1].child.children[1].child.code, "{");
  assert.deepEqual(parseSignature("(ii)(ss)").map((t) => t.children.length), [2, 2]);
  for (const bad of ["a", "(i", "{sv", "z", "a{s"]) assert.throws(() => parseSignature(bad), undefined, bad);
});

test("D-Bus: Werte aller Typen überstehen Schreiben und Lesen", () => {
  const signature = "ybnqiuxtdsoga{sv}a(yv)ayasa{qv}(sb)vaay";
  const values = [
    200, true, -5, 65000, -100000, 4000000000, -5, 9007199254740991, 1.5, "Tëxt ✓", "/org/bluez/hci0", "a{sv}",
    { Name: variant("s", "Lampe"), RSSI: variant("n", -60), Data: variant("ay", Buffer.from([1, 2, 3])), Leer: variant("as", []), Tief: variant("a{sv}", { x: variant("u", 7) }) },
    [[1, variant("o", "/x")], [8, variant("g", "ay")]],
    Buffer.from([0x56, 1, 2, 3]),
    ["a", "bc"],
    { 20808: variant("ay", Buffer.from("364656")) },
    ["s", false],
    variant("(ii)", [1, -2]),
    [Buffer.from([1]), Buffer.alloc(0), Buffer.from([2, 3])],
  ];
  assert.deepEqual(unmarshal(signature, marshal(signature, values)), [
    200, true, -5, 65000, -100000, 4000000000, -5, 9007199254740991, 1.5, "Tëxt ✓", "/org/bluez/hci0", "a{sv}",
    { Name: "Lampe", RSSI: -60, Data: Buffer.from([1, 2, 3]), Leer: [], Tief: { x: 7 } },
    [[1, "/x"], [8, "ay"]],
    Buffer.from([0x56, 1, 2, 3]),
    ["a", "bc"],
    { 20808: Buffer.from("364656") },
    ["s", false],
    [1, -2],
    [Buffer.from([1]), Buffer.alloc(0), Buffer.from([2, 3])],
  ]);
});

test("D-Bus: Ausrichtung entspricht der Spezifikation", () => {
  // Byte, dann uint32: drei Füllbytes. Leeres Feld von Strukturen: Länge 0, auf 8 ausgerichtet.
  assert.equal(marshal("yu", [1, 2]).toString("hex"), "0100000002000000");
  assert.equal(marshal("ya(ii)", [1, []]).toString("hex"), "0100000000000000");
  assert.equal(marshal("s", ["ab"]).toString("hex"), "02000000616200");
  assert.equal(marshal("ay", [Buffer.from([9, 8])]).toString("hex"), "020000000908");
  // Großes Ende zuerst lesen
  assert.deepEqual(unmarshal("us", Buffer.from("0000000700000002616200", "hex"), false), [7, "ab"]);
});

test("D-Bus: Nachrichten bauen und lesen", () => {
  const bytes = buildMessage({
    type: TYPE.CALL, serial: 7, destination: "org.bluez", path: "/org/bluez/hci0/dev_AA/service0010/char0011",
    interface: "org.bluez.GattCharacteristic1", member: "WriteValue", signature: "aya{sv}",
    body: [Buffer.from([0x56, 255, 0, 10, 0, 0xf0, 0xaa]), { type: variant("s", "command") }],
  });
  assert.equal(bytes.length % 1, 0);
  // unvollständig: noch nichts zu lesen
  assert.equal(parseMessage(bytes.subarray(0, 10)), null);
  assert.equal(parseMessage(bytes.subarray(0, bytes.length - 1)), null);
  const two = Buffer.concat([bytes, bytes]);
  const { size, message } = parseMessage(two);
  assert.equal(size, bytes.length);
  assert.deepEqual(
    { ...message, body: [message.body[0].toString("hex"), message.body[1]] },
    {
      type: TYPE.CALL, flags: 0, serial: 7, path: "/org/bluez/hci0/dev_AA/service0010/char0011",
      interface: "org.bluez.GattCharacteristic1", member: "WriteValue", errorName: undefined, replySerial: undefined,
      destination: "org.bluez", sender: undefined, signature: "aya{sv}", body: ["56ff000a00f0aa", { type: "command" }],
    }
  );
  // ohne Inhalt
  const empty = parseMessage(buildMessage({ type: TYPE.RETURN, serial: 2, replySerial: 7 })).message;
  assert.deepEqual([empty.type, empty.replySerial, empty.body], [TYPE.RETURN, 7, []]);
  assert.throws(() => parseMessage(Buffer.from("7a01000100000000010000000000000000", "hex")));
});

test("D-Bus: Busadressen", () => {
  assert.equal(socketPath("unix:path=/run/dbus/system_bus_socket"), "/run/dbus/system_bus_socket");
  assert.equal(socketPath("tcp:host=x;unix:path=/tmp/a%20b,guid=123"), "/tmp/a b");
  assert.equal(socketPath("unix:abstract=/tmp/dbus-X"), "\0/tmp/dbus-X");
  assert.throws(() => socketPath("tcp:host=localhost,port=1"));
});
