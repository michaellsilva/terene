import { createHash, randomBytes } from "node:crypto";
import database from "#infra/database.js";

// Fixed lifetime, not extended on use. Whoever leaves the company can no longer sign in with Google
// and loses access when the session ends, even with the browser still open.
const EXPIRATION_IN_SECONDS = 7 * 24 * 60 * 60;

async function create(userId) {
  const token = randomBytes(48).toString("base64url");

  await database.query({
    text: `
      INSERT INTO sessions (token_hash, user_id, expires_at)
      VALUES ($1, $2, now() + make_interval(secs => $3));`,
    values: [hashToken(token), userId, EXPIRATION_IN_SECONDS],
  });

  return { token, maxAge: EXPIRATION_IN_SECONDS };
}

async function findUserByToken(token) {
  if (!token) {
    return null;
  }

  const result = await database.query({
    text: `
      SELECT users.id, users.email, users.name, users.role, users.created_at, users.updated_at
      FROM sessions
      JOIN users ON users.id = sessions.user_id
      WHERE sessions.token_hash = $1 AND sessions.expires_at > now();`,
    values: [hashToken(token)],
  });

  return result.rows[0] ?? null;
}

async function expire(token) {
  const result = await database.query({
    text: `
      UPDATE sessions SET expires_at = now()
      WHERE token_hash = $1 AND expires_at > now()
      RETURNING id, expires_at, created_at;`,
    values: [hashToken(token)],
  });

  return result.rows[0] ?? null;
}

// Only the hash is stored: a copy of the database does not hand out valid sessions
function hashToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

const session = {
  create,
  findUserByToken,
  expire,
};

export default session;
