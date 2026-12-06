import { createHash } from "node:crypto";
import database from "#infra/database.js";
import { TooManyRequestsError } from "#infra/errors.js";

// How many counted attempts each action allows, by email and by the address they come from, in a
// window that slides: an attempt stops counting when it is older than the window.
// - login counts the failed attempts only, and a right password clears the email's count. The email
//   limit stops guessing one person's password; the address limit, trying one password on many emails.
// - signup and password_reset count every attempt, because each one sends an email. An office shares
//   one address, so its limit leaves room for a whole team on the same day.
const ACTIONS = {
  login: {
    message: "Muitas tentativas de login seguidas.",
    limits: { email: 5, address: 20 },
    windowSeconds: 15 * 60,
  },
  signup: {
    message: "Muitas tentativas de cadastro seguidas.",
    limits: { email: 3, address: 20 },
    windowSeconds: 60 * 60,
  },
  password_reset: {
    message: "Muitos pedidos de troca de senha seguidos.",
    limits: { email: 3, address: 20 },
    windowSeconds: 60 * 60,
  },
};

// Longer than any window: older rows are deleted as new attempts come
const KEEP = "1 day";

const COUNT_HITS = `
  WITH pruned AS (
    DELETE FROM rate_limit_hits WHERE hit_at < now() - interval '${KEEP}'
  )
  SELECT
    limits.max,
    count(hits.id)::int AS hits,
    ceil(extract(epoch FROM min(hits.hit_at) + make_interval(secs => $3) - now()))::int AS retry_after
  FROM unnest($1::text[], $2::int[]) AS limits (key_hash, max)
  LEFT JOIN rate_limit_hits AS hits
    ON hits.key_hash = limits.key_hash AND hits.hit_at > now() - make_interval(secs => $3)
  GROUP BY limits.key_hash, limits.max;
`;

// Refuses the attempt when the email or the address already reached the limit. The refused attempt is
// not counted, so waiting the time in the answer is enough.
async function assertAllowed(action, attempt) {
  const { message, limits, windowSeconds } = ACTIONS[action];
  const keys = keysOf(action, attempt);

  if (keys.length === 0) {
    return;
  }

  const result = await database.query({
    text: COUNT_HITS,
    values: [
      keys.map((key) => key.hash),
      keys.map((key) => limits[key.by]),
      windowSeconds,
    ],
  });
  const blocked = result.rows.filter((row) => row.hits >= row.max);

  if (blocked.length === 0) {
    return;
  }

  const retryAfterSeconds = Math.max(
    1,
    ...blocked.map((row) => row.retry_after),
  );
  const minutes = Math.ceil(retryAfterSeconds / 60);

  throw new TooManyRequestsError({
    message,
    action: `Espere ${minutes} ${minutes === 1 ? "minuto" : "minutos"} e tente de novo.`,
    retryAfterSeconds,
  });
}

async function record(action, attempt) {
  const keys = keysOf(action, attempt);

  if (keys.length === 0) {
    return;
  }

  await database.query({
    text: "INSERT INTO rate_limit_hits (key_hash) SELECT unnest($1::text[]);",
    values: [keys.map((key) => key.hash)],
  });
}

// Checks, then counts this attempt
async function consume(action, attempt) {
  await assertAllowed(action, attempt);
  await record(action, attempt);
}

async function clear(action, attempt) {
  const keys = keysOf(action, attempt);

  if (keys.length === 0) {
    return;
  }

  await database.query({
    text: "DELETE FROM rate_limit_hits WHERE key_hash = ANY($1::text[]);",
    values: [keys.map((key) => key.hash)],
  });
}

// "login:email:ana@example.com" and "login:address:203.0.113.7", kept only as their SHA-256
function keysOf(action, { email, address } = {}) {
  const values = {
    email: typeof email === "string" ? email.trim().toLowerCase() : "",
    address: address ?? "",
  };

  return Object.entries(values)
    .filter(([, value]) => value !== "")
    .map(([by, value]) => ({
      by,
      hash: createHash("sha256")
        .update(`${action}:${by}:${value}`)
        .digest("hex"),
    }));
}

const rateLimit = {
  assertAllowed,
  record,
  consume,
  clear,
};

export default rateLimit;
