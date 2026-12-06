import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

// Passwords are stored as scrypt hashes, with Node's own crypto: "scrypt$N$r$p$salt$hash". The cost
// goes with each hash, so raising it later keeps the old ones working.
const scryptAsync = promisify(scrypt);
const COST = { N: 2 ** 15, r: 8, p: 1 };
const KEY_LENGTH = 64;
const SALT_LENGTH = 16;
// scrypt needs 128 * N * r bytes, a little over Node's default limit of 32 MiB
const MAX_MEMORY = 64 * 1024 * 1024;

async function hash(password) {
  const salt = randomBytes(SALT_LENGTH);
  const key = await derive(password, salt, COST);

  return [
    "scrypt",
    COST.N,
    COST.r,
    COST.p,
    salt.toString("base64"),
    key.toString("base64"),
  ].join("$");
}

async function compare(password, stored) {
  const [scheme, N, r, p, salt, key] = String(stored).split("$");

  if (scheme !== "scrypt" || !salt || !key) {
    return false;
  }

  const expected = Buffer.from(key, "base64");
  const actual = await derive(password, Buffer.from(salt, "base64"), {
    N: Number(N),
    r: Number(r),
    p: Number(p),
  });

  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function derive(password, salt, { N, r, p }) {
  return scryptAsync(String(password).normalize("NFKC"), salt, KEY_LENGTH, {
    N,
    r,
    p,
    maxmem: MAX_MEMORY,
  });
}

const password = {
  hash,
  compare,
};

export default password;
