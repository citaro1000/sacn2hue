"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { parseAddress, formatAddress, formatEnd, nextAddress, checkAddress } = require("../public/address");

test("liest die üblichen Schreibweisen", () => {
  assert.deepEqual(parseAddress("1.101"), { u: 1, a: 101 });
  assert.deepEqual(parseAddress("1/101"), { u: 1, a: 101 });
  assert.deepEqual(parseAddress("2,17"), { u: 2, a: 17 }); // Komma vom deutschen Ziffernblock
  assert.deepEqual(parseAddress(" 3 : 5 "), { u: 3, a: 5 });
  assert.deepEqual(parseAddress("12 400"), { u: 12, a: 400 });
});

test("einzelne Zahl: bis 512 Universum 1, darüber absolut", () => {
  assert.deepEqual(parseAddress("101"), { u: 1, a: 101 });
  assert.deepEqual(parseAddress("512"), { u: 1, a: 512 });
  assert.deepEqual(parseAddress("513"), { u: 2, a: 1 });
  assert.deepEqual(parseAddress("1024"), { u: 2, a: 512 });
});

test("leerer Text heißt: nicht gepatcht", () => {
  assert.equal(parseAddress(""), null);
  assert.equal(parseAddress("   "), null);
  assert.equal(parseAddress(null), null);
});

test("weist Unsinn und falsche Bereiche zurück", () => {
  assert.throws(() => parseAddress("abc"));
  assert.throws(() => parseAddress("1.0"));
  assert.throws(() => parseAddress("1.513"));
  assert.throws(() => parseAddress("0.5"));
  assert.throws(() => parseAddress("64000.1"));
  assert.throws(() => parseAddress("0"));
  assert.throws(() => parseAddress("1.2.3"));
});

test("RGB braucht drei Kanäle im selben Universum", () => {
  assert.deepEqual(parseAddress("1.510", 3), { u: 1, a: 510 });
  assert.throws(() => parseAddress("1.511", 3), /510/);
  assert.throws(() => checkAddress({ u: 1, a: 512 }, 3));
  assert.throws(() => checkAddress({ u: 1.5, a: 1 }, 1));
  assert.throws(() => checkAddress(null, 1));
});

test("schreibt Adressen dreistellig", () => {
  assert.equal(formatAddress({ u: 1, a: 1 }), "1.001");
  assert.equal(formatAddress({ u: 12, a: 400 }), "12.400");
  assert.equal(formatAddress(null), "");
  assert.equal(formatEnd({ u: 1, a: 2 }, 3), "1.004");
});

test("fortlaufendes Patchen springt am Ende ins nächste Universum", () => {
  assert.deepEqual(nextAddress({ u: 1, a: 1 }, 4, 4), { u: 1, a: 5 });
  assert.deepEqual(nextAddress({ u: 1, a: 505 }, 4, 4), { u: 1, a: 509 });
  assert.deepEqual(nextAddress({ u: 1, a: 509 }, 4, 4), { u: 2, a: 1 });
  assert.deepEqual(nextAddress({ u: 1, a: 507 }, 3, 3), { u: 1, a: 510 });
  assert.deepEqual(nextAddress({ u: 1, a: 510 }, 3, 3), { u: 2, a: 1 });
});
