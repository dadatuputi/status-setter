import { test } from "node:test";
import assert from "node:assert/strict";
import { decrypt, encrypt, hmacHex, randomToken, sha256Hex, verifySlack } from "../src/core/crypto.ts";

const KEY = Buffer.alloc(32, 7).toString("base64");
const OTHER = Buffer.alloc(32, 8).toString("base64");

test("encrypts and decrypts; the wrong key fails", async () => {
  const enc = await encrypt(KEY, "xoxp-secret");
  assert.ok(!enc.includes("xoxp"));
  assert.equal(await decrypt(KEY, enc), "xoxp-secret");
  await assert.rejects(decrypt(OTHER, enc));
});

test("hashes and random tokens", async () => {
  assert.equal(await sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  const a = randomToken();
  assert.match(a, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(a, randomToken());
});

test("Slack signatures: valid, stale, tampered", async () => {
  const secret = "signing";
  const ts = "1700000000";
  const body = "token=x&command=%2Ftravel";
  const sig = "v0=" + (await hmacHex(secret, `v0:${ts}:${body}`));
  assert.equal(await verifySlack(secret, ts, body, sig, 1700000100), true);
  assert.equal(await verifySlack(secret, ts, body, sig, 1700000000 + 6 * 60), false);
  assert.equal(await verifySlack(secret, ts, body + "&x=1", sig, 1700000100), false);
  assert.equal(await verifySlack(secret, ts, body, "v0=00", 1700000100), false);
});
