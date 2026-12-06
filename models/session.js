import { createHash, randomBytes } from "node:crypto";
import database from "#infra/database.js";

// A session lasts 30 days from the last time it was used: each page and GET /api/v1/user push it on
const EXPIRATION_IN_MILLISECONDS = 30 * 24 * 60 * 60 * 1000;
const PUBLIC_COLUMNS = "id, user_id, expires_at, created_at, updated_at";

// The token goes to the browser; only its hash is kept here
async function create(userId) {
  const token = randomBytes(48).toString("base64url");
  const result = await database.query({
    text: `
      INSERT INTO sessions (token_hash, user_id, expires_at)
      VALUES ($1, $2, $3)
      RETURNING ${PUBLIC_COLUMNS};`,
    values: [hashToken(token), userId, expiresAt()],
  });

  return { session: result.rows[0], token };
}

// The session and its user, or null when the token is unknown or the session ended
async function findValidByToken(token) {
  if (typeof token !== "string" || token === "") {
    return null;
  }

  const result = await database.query({
    text: `
      SELECT
        sessions.id, sessions.user_id, sessions.expires_at, sessions.created_at, sessions.updated_at,
        users.username, users.email, users.features, users.cities,
        users.created_at AS user_created_at, users.updated_at AS user_updated_at
      FROM sessions
      JOIN users ON users.id = sessions.user_id
      WHERE sessions.token_hash = $1 AND sessions.expires_at > now();`,
    values: [hashToken(token)],
  });

  if (result.rowCount === 0) {
    return null;
  }

  const row = result.rows[0];

  return {
    session: {
      id: row.id,
      user_id: row.user_id,
      expires_at: row.expires_at,
      created_at: row.created_at,
      updated_at: row.updated_at,
    },
    user: {
      id: row.user_id,
      username: row.username,
      email: row.email,
      features: row.features,
      cities: row.cities,
      created_at: row.user_created_at,
      updated_at: row.user_updated_at,
    },
  };
}

async function renew(sessionId) {
  const result = await database.query({
    text: `
      UPDATE sessions SET expires_at = $2, updated_at = now()
      WHERE id = $1
      RETURNING ${PUBLIC_COLUMNS};`,
    values: [sessionId, expiresAt()],
  });

  return result.rows[0];
}

async function expire(sessionId) {
  const result = await database.query({
    text: `
      UPDATE sessions SET expires_at = now(), updated_at = now()
      WHERE id = $1
      RETURNING ${PUBLIC_COLUMNS};`,
    values: [sessionId],
  });

  return result.rows[0];
}

// Ends every open session of the user but `exceptId`: after a new password, only the browser that
// set it stays logged in
async function expireAllOfUser(userId, exceptId = null) {
  const result = await database.query({
    text: `
      UPDATE sessions SET expires_at = now(), updated_at = now()
      WHERE user_id = $1 AND id IS DISTINCT FROM $2 AND expires_at > now();`,
    values: [userId, exceptId],
  });

  return result.rowCount;
}

function expiresAt() {
  return new Date(Date.now() + EXPIRATION_IN_MILLISECONDS);
}

function hashToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

const session = {
  EXPIRATION_IN_MILLISECONDS,
  create,
  findValidByToken,
  renew,
  expire,
  expireAllOfUser,
};

export default session;
