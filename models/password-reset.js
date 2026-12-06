import { createHash, randomBytes } from "node:crypto";
import database from "#infra/database.js";
import email from "#infra/email.js";
import { NotFoundError } from "#infra/errors.js";
import webserver from "#infra/webserver.js";
import rateLimit from "#models/rate-limit.js";
import session from "#models/session.js";
import user from "#models/user.js";

// "Forgot my password": a link by email that works once, for an hour. The answer is the same whether
// the email has an account or not, and a company email without an account gets an email saying so,
// so neither the answer nor its time tells which emails have an account.
const EXPIRATION_IN_MILLISECONDS = 60 * 60 * 1000;
const PUBLIC_COLUMNS =
  "id, user_id, used_at, expires_at, created_at, updated_at";
// 48 random bytes in base64url, as the session tokens
const TOKEN = /^[\w-]{64}$/;

// Asked on /recuperar-senha. Every request counts against the email and the address it comes from
// (models/rate-limit.js), since each one sends an email.
async function request(input, { address } = {}) {
  await rateLimit.consume("password_reset", { email: input?.email, address });

  const to = user.validEmail(input?.email);
  const account = await user.findOneByEmail(to);

  if (account) {
    const token = randomBytes(48).toString("base64url");
    await database.query({
      text: `
        INSERT INTO password_reset_tokens (token_hash, user_id, expires_at)
        VALUES ($1, $2, $3);`,
      values: [
        hashToken(token),
        account.id,
        new Date(Date.now() + EXPIRATION_IN_MILLISECONDS),
      ],
    });
    await sendLink(account, token);
  } else {
    await sendNoAccount(to);
  }

  return { email: to };
}

async function findValid(token) {
  const result = TOKEN.test(String(token))
    ? await database.query({
        text: `
          SELECT ${PUBLIC_COLUMNS} FROM password_reset_tokens
          WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now();`,
        values: [hashToken(token)],
      })
    : { rows: [] };

  if (result.rows.length === 0) {
    throw linkNotValid();
  }

  return result.rows[0];
}

// Uses the link: the new password replaces the old one, the account's other links stop working, every
// session ends and the failed logins of the email stop counting. A password too short leaves the link
// as it was, to try again.
async function reset(token, newPassword) {
  const found = await findValid(token);
  const passwordHash = await user.hashNewPassword(newPassword);
  const client = await database.getNewClient();
  let used;
  let accountEmail;

  try {
    await client.query("BEGIN;");
    const result = await client.query({
      text: `
        UPDATE password_reset_tokens SET used_at = now(), updated_at = now()
        WHERE id = $1 AND used_at IS NULL AND expires_at > now()
        RETURNING ${PUBLIC_COLUMNS};`,
      values: [found.id],
    });

    // Two clicks at the same moment: the second finds the link used
    if (result.rowCount === 0) {
      throw linkNotValid();
    }

    used = result.rows[0];
    const account = await client.query({
      text: "UPDATE users SET password = $2, updated_at = now() WHERE id = $1 RETURNING email;",
      values: [found.user_id, passwordHash],
    });
    accountEmail = account.rows[0].email;
    await client.query({
      text: `
        UPDATE password_reset_tokens SET used_at = now(), updated_at = now()
        WHERE user_id = $1 AND used_at IS NULL;`,
      values: [found.user_id],
    });
    await client.query("COMMIT;");
  } catch (error) {
    await client.query("ROLLBACK;");
    throw error;
  } finally {
    await client.end();
  }

  await session.expireAllOfUser(found.user_id);
  await rateLimit.clear("login", { email: accountEmail });

  return used;
}

async function sendLink(account, token) {
  await email.send({
    to: account.email,
    subject: "Troque a senha do Terene",
    text: [
      `Olá, ${account.username}!`,
      "",
      "Recebemos um pedido para trocar a senha da sua conta no Terene. Para criar uma senha nova, abra o link abaixo:",
      "",
      `${webserver.origin()}/recuperar-senha/${token}`,
      "",
      "O link vale por 1 hora e funciona uma vez. Se você não pediu, ignore este email: sua senha continua a mesma.",
    ].join("\n"),
  });
}

async function sendNoAccount(to) {
  await email.send({
    to,
    subject: "Troca de senha no Terene",
    text: [
      "Olá!",
      "",
      "Recebemos um pedido para trocar a senha do Terene com este email, mas não há conta com ele.",
      "",
      `Para criar uma conta, acesse ${webserver.origin()}/cadastro`,
      "",
      "Se você não pediu, ignore este email.",
    ].join("\n"),
  });
}

function linkNotValid() {
  return new NotFoundError({
    message:
      "Este link de troca de senha não vale mais: ele já foi usado, expirou ou a senha já foi trocada.",
    action: "Peça um novo link em Esqueci a senha.",
  });
}

function hashToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

const passwordReset = {
  EXPIRATION_IN_MILLISECONDS,
  request,
  findValid,
  reset,
};

export default passwordReset;
