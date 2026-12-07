import database from "#infra/database.js";
import email from "#infra/email.js";
import { NotFoundError } from "#infra/errors.js";
import webserver from "#infra/webserver.js";
import authentication from "#models/authentication.js";
import authorization from "#models/authorization.js";
import rateLimit from "#models/rate-limit.js";
import user from "#models/user.js";

// The link in the email works once, for a day, and asks for the password chosen at sign-up: whoever
// signs up with someone else's email cannot get that person to activate the account for them. A person
// who lets the link expire gets a new one by trying to log in.
const EXPIRATION_IN_MILLISECONDS = 24 * 60 * 60 * 1000;
const PUBLIC_COLUMNS =
  "id, user_id, used_at, expires_at, created_at, updated_at";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function create(userId) {
  const result = await database.query({
    text: `
      INSERT INTO user_activation_tokens (user_id, expires_at)
      VALUES ($1, $2)
      RETURNING ${PUBLIC_COLUMNS};`,
    values: [userId, new Date(Date.now() + EXPIRATION_IN_MILLISECONDS)],
  });

  return result.rows[0];
}

async function sendEmailToUser(account, token) {
  await email.send({
    to: account.email,
    subject: "Ative sua conta no Terene",
    text: [
      `Olá, ${account.username}!`,
      "",
      "Clique no link abaixo e digite a senha que você escolheu no cadastro para ativar sua conta no Terene:",
      "",
      `${webserver.origin()}/cadastro/ativar/${token.id}`,
      "",
      "O link vale por 24 horas. Se você não pediu esta conta, ignore este email: sem a senha do cadastro, ninguém a ativa.",
    ].join("\n"),
  });
}

// A new token and the email with it, for a new account or for one that lost its link
async function sendTo(account) {
  const token = await create(account.id);
  await sendEmailToUser(account, token);
  return token;
}

// A new link for an account that logs in before activating. Each one is an email, so an email gets a few
// an hour (models/rate-limit.js): someone who knows the password cannot flood the inbox.
async function resendTo(account) {
  await rateLimit.consume("activation", { email: account.email });
  return sendTo(account);
}

async function findValidById(tokenId) {
  const result = UUID.test(String(tokenId))
    ? await database.query({
        text: `
          SELECT ${PUBLIC_COLUMNS} FROM user_activation_tokens
          WHERE id = $1 AND used_at IS NULL AND expires_at > now();`,
        values: [tokenId],
      })
    : { rowCount: 0, rows: [] };

  if (result.rowCount === 0) {
    throw linkNotValid();
  }

  return result.rows[0];
}

// With the password of the sign-up, uses the token and gives the account the features of an activated
// user, in one transaction
async function activate(tokenId, providedPassword, { address } = {}) {
  const token = await findValidById(tokenId);
  const account = await user.findOneById(token.user_id);
  await authentication.assertSignUpPassword(account, providedPassword, {
    address,
  });

  const client = await database.getNewClient();

  try {
    await client.query("BEGIN;");
    const used = await client.query({
      text: `
        UPDATE user_activation_tokens SET used_at = now(), updated_at = now()
        WHERE id = $1 AND used_at IS NULL
        RETURNING ${PUBLIC_COLUMNS};`,
      values: [token.id],
    });

    // Two clicks at the same moment: the second finds the token used
    if (used.rowCount === 0) {
      throw linkNotValid();
    }

    // The features of an activated user replace the pending ones; any extra features stay
    await client.query({
      text: `
        UPDATE users
        SET features = ARRAY(
          SELECT DISTINCT unnest(array_remove(features, 'read:activation_token') || $2::varchar[])
          ORDER BY 1
        ),
        updated_at = now()
        WHERE id = $1;`,
      values: [token.user_id, authorization.features.activated],
    });
    await client.query("COMMIT;");

    return used.rows[0];
  } catch (error) {
    await client.query("ROLLBACK;");
    throw error;
  } finally {
    await client.end();
  }
}

function linkNotValid() {
  return new NotFoundError({
    message:
      "Este link de ativação não vale mais: ele já foi usado ou expirou.",
    action: "Faça login com seu email e senha para receber um novo link.",
  });
}

function isPending(account) {
  return account.features.includes("read:activation_token");
}

const activation = {
  EXPIRATION_IN_MILLISECONDS,
  create,
  sendTo,
  resendTo,
  findValidById,
  activate,
  isPending,
};

export default activation;
