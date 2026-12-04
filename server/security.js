"use strict";
const crypto = require("crypto");
const { promisify } = require("util");
const scrypt = promisify(crypto.scrypt);

class Bucket {
  constructor(capacity, perSec) { this.cap = capacity; this.rate = perSec; this.tokens = capacity; this.t = Date.now(); }
  take(n = 1) {
    const now = Date.now();
    this.tokens = Math.min(this.cap, this.tokens + ((now - this.t) / 1000) * this.rate);
    this.t = now;
    if (this.tokens < n) return false;
    this.tokens -= n;
    return true;
  }
}

/** Sliding-window counter per key, e.g. room creations per IP. */
class WindowLimiter {
  constructor(max, windowMs) { this.max = max; this.win = windowMs; this.m = new Map(); }
  hit(key) {
    const now = Date.now();
    const arr = (this.m.get(key) || []).filter((t) => now - t < this.win);
    if (arr.length >= this.max) { this.m.set(key, arr); return false; }
    arr.push(now);
    this.m.set(key, arr);
    return true;
  }
  sweep() { const now = Date.now(); for (const [k, a] of this.m) if (!a.some((t) => now - t < this.win)) this.m.delete(k); }
}

async function hashPin(pin) {
  const salt = crypto.randomBytes(16);
  return { salt, hash: await scrypt(String(pin), salt, 32) };
}
async function checkPin(rec, pin) {
  const h = await scrypt(String(pin), rec.salt, 32);
  return crypto.timingSafeEqual(h, rec.hash);
}

const newToken = () => crypto.randomBytes(24).toString("base64url");
const sha256 = (s) => crypto.createHash("sha256").update(s).digest();
const tokenOk = (stored, given) => {
  if (typeof given !== "string" || given.length > 64) return false;
  return crypto.timingSafeEqual(stored, sha256(given));
};

// unambiguous room code alphabet (no 0/O/1/I/L)
const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
function newRoomCode(len = 6) {
  let s = "";
  for (let i = 0; i < len; i++) s += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  return s;
}
const validPin = (p) => typeof p === "string" && /^[A-Za-z0-9]{4,10}$/.test(p);
function cleanName(n) {
  const s = String(n ?? "").replace(/[\u0000-\u001f\u007f<>&"'`\\]/g, "").replace(/\s+/g, " ").trim().slice(0, 14);
  return s || "Player";
}

module.exports = { Bucket, WindowLimiter, hashPin, checkPin, newToken, sha256, tokenOk, newRoomCode, validPin, cleanName, CODE_ALPHABET };
