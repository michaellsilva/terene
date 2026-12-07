import { createHash } from "node:crypto";
import database from "#infra/database.js";
import { TooManyRequestsError } from "#infra/errors.js";

// How many counted attempts each action allows, by email and by the address they come from, in a
// window that slides: an attempt stops counting when it is older than the window.
// - login counts each attempt before the password is checked, and a right password takes its own back
//   and clears the email's count: only the failed ones stay. The email limit stops guessing one
//   person's password; the address limit, trying one password on many emails.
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
  // A new activation link when an account not yet activated logs in: counted by email only, since the
  // password was right
  activation: {
    message: "Muitos emails de ativação seguidos.",
    limits: { email: 3 },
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

// Counts this attempt, unless the email or the address already reached the limit: then it is refused and
// not counted, so waiting the time in the answer is enough. Attempts on the same email or address wait
// for each other here, so a burst of them sent at once cannot all pass the count before any of them is
// saved. Returns the ids of the rows saved, for `clear` to take back when the attempt went well.
async function consume(action, attempt) {
  const { limits, windowSeconds } = ACTIONS[action];
  const keys = keysOf(action, attempt);

  if (keys.length === 0) {
    return [];
  }

  const hashes = keys.map((key) => key.hash);
  const client = await database.getNewClient();

  try {
    await client.query("BEGIN;");

    // One key at a time and always in the same order, so two attempts that share a key never wait for
    // each other in a circle. The lock ends with the transaction.
    for (const hash of [...hashes].sort()) {
      await client.query({
        text: "SELECT pg_advisory_xact_lock(hashtextextended($1, 0));",
        values: [hash],
      });
    }

    const counted = await client.query({
      text: COUNT_HITS,
      values: [hashes, keys.map((key) => limits[key.by]), windowSeconds],
    });
    const blocked = counted.rows.filter((row) => row.hits >= row.max);

    if (blocked.length > 0) {
      throw tooManyAttempts(action, blocked);
    }

    const saved = await client.query({
      text: "INSERT INTO rate_limit_hits (key_hash) SELECT unnest($1::text[]) RETURNING id;",
      values: [hashes],
    });
    await client.query("COMMIT;");

    return saved.rows.map((row) => row.id);
  } catch (error) {
    await client.query("ROLLBACK;");
    throw error;
  } finally {
    await client.end();
  }
}

// Stops counting what the attempt's email or address counted so far, and the rows `consume` saved for
// the attempt itself (`hits`): a right password does not count as a failed login
async function clear(action, attempt, hits = []) {
  const keys = keysOf(action, attempt);

  if (keys.length === 0 && hits.length === 0) {
    return;
  }

  await database.query({
    text: "DELETE FROM rate_limit_hits WHERE key_hash = ANY($1::text[]) OR id = ANY($2::uuid[]);",
    values: [keys.map((key) => key.hash), hits],
  });
}

function tooManyAttempts(action, blocked) {
  const retryAfterSeconds = Math.max(
    1,
    ...blocked.map((row) => row.retry_after),
  );
  const minutes = Math.ceil(retryAfterSeconds / 60);

  return new TooManyRequestsError({
    message: ACTIONS[action].message,
    action: `Espere ${minutes} ${minutes === 1 ? "minuto" : "minutos"} e tente de novo.`,
    retryAfterSeconds,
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
  consume,
  clear,
};

export default rateLimit;
