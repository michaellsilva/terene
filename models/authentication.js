import database from "#infra/database.js";
import { ForbiddenError, ValidationError } from "#infra/errors.js";
import oidc from "#infra/oidc.js";

const LOGIN_ATTEMPT_EXPIRATION_IN_SECONDS = 10 * 60;

async function startGoogleLogin() {
  const request = await oidc.createAuthorizationRequest();

  await database.query({
    text: `
      WITH expired AS (DELETE FROM login_attempts WHERE expires_at < now())
      INSERT INTO login_attempts (state, code_verifier, nonce, expires_at)
      VALUES ($1, $2, $3, now() + make_interval(secs => $4));`,
    values: [
      request.state,
      request.codeVerifier,
      request.nonce,
      LOGIN_ATTEMPT_EXPIRATION_IN_SECONDS,
    ],
  });

  return {
    authorizationUrl: request.url,
    state: request.state,
    expiresIn: LOGIN_ATTEMPT_EXPIRATION_IN_SECONDS,
  };
}

async function finishGoogleLogin({ callbackUrl, stateFromCookie }) {
  const state = callbackUrl.searchParams.get("state");

  // The cookie ties the callback to the browser that started the login (login CSRF)
  if (!state || state !== stateFromCookie) {
    throw invalidLoginAttemptError();
  }

  const attempt = await consumeLoginAttempt(state);

  if (!attempt) {
    throw invalidLoginAttemptError();
  }

  const claims = await oidc.exchangeCode({
    callbackUrl,
    state,
    nonce: attempt.nonce,
    codeVerifier: attempt.code_verifier,
  });

  return toCompanyIdentity(claims);
}

// Deleting the row makes every attempt single-use, even if the callback URL is replayed
async function consumeLoginAttempt(state) {
  const result = await database.query({
    text: `
      DELETE FROM login_attempts WHERE state = $1
      RETURNING code_verifier, nonce, expires_at > now() AS is_valid;`,
    values: [state],
  });

  const attempt = result.rows[0];
  return attempt?.is_valid ? attempt : null;
}

function toCompanyIdentity(claims) {
  const companyDomain = process.env.GOOGLE_OIDC_HOSTED_DOMAIN;

  // Without the domain, a personal account (no "hd" claim) would match an empty setting
  if (!companyDomain) {
    throw new Error("GOOGLE_OIDC_HOSTED_DOMAIN is not set.");
  }

  const isCompanyAccount =
    claims.hd === companyDomain &&
    claims.email_verified === true &&
    typeof claims.email === "string";

  if (!isCompanyAccount) {
    throw new ForbiddenError({
      message: "Esta conta Google não é da empresa.",
      action: "Entre com a sua conta Google da empresa.",
    });
  }

  return {
    googleSub: claims.sub,
    email: claims.email.toLowerCase(),
    name: claims.name || claims.email,
  };
}

function invalidLoginAttemptError() {
  return new ValidationError({
    message: "O login com o Google expirou ou não é válido.",
    action: 'Clique em "Entrar com Google" de novo.',
  });
}

const authentication = {
  startGoogleLogin,
  finishGoogleLogin,
};

export default authentication;
