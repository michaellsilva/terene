import * as client from "openid-client";
import { ServiceError, ValidationError } from "#infra/errors.js";

let configurationPromise;

// Discovery runs once per process. A failure is not cached, so the next request tries again.
function getConfiguration() {
  configurationPromise ??= discover().catch((error) => {
    configurationPromise = undefined;
    throw error;
  });
  return configurationPromise;
}

const REQUIRED_SETTINGS = [
  "APP_URL",
  "GOOGLE_OIDC_ISSUER",
  "GOOGLE_OIDC_CLIENT_ID",
  "GOOGLE_OIDC_CLIENT_SECRET",
  "GOOGLE_OIDC_HOSTED_DOMAIN",
];

async function discover() {
  const missingSettings = REQUIRED_SETTINGS.filter(
    (name) => !process.env[name],
  );

  if (missingSettings.length > 0) {
    throw new Error(`Google sign-in is missing ${missingSettings.join(", ")}.`);
  }

  const issuer = new URL(process.env.GOOGLE_OIDC_ISSUER);
  // Only the local stand-in for Google speaks plain HTTP. openid-client flags allowInsecureRequests
  // as deprecated just to make it stand out: its docs reserve it for local development and tests.
  const isPlainHttp = issuer.protocol === "http:";

  if (isPlainHttp && process.env.NODE_ENV === "production") {
    throw new Error("GOOGLE_OIDC_ISSUER must use HTTPS in production.");
  }

  try {
    return await client.discovery(
      issuer,
      process.env.GOOGLE_OIDC_CLIENT_ID,
      process.env.GOOGLE_OIDC_CLIENT_SECRET,
      undefined,
      {
        execute: isPlainHttp ? [client.allowInsecureRequests] : [],
        timeout: 10,
      },
    );
  } catch (error) {
    throw unavailableError(error);
  }
}

async function createAuthorizationRequest() {
  const configuration = await getConfiguration();
  const codeVerifier = client.randomPKCECodeVerifier();
  const state = client.randomState();
  const nonce = client.randomNonce();

  const url = client.buildAuthorizationUrl(configuration, {
    redirect_uri: getRedirectUri(),
    scope: "openid email profile",
    code_challenge: await client.calculatePKCECodeChallenge(codeVerifier),
    code_challenge_method: "S256",
    state,
    nonce,
    // Google lists only accounts from this domain. The ID token is still checked after login.
    hd: process.env.GOOGLE_OIDC_HOSTED_DOMAIN,
    prompt: "select_account",
  });

  return { url, state, nonce, codeVerifier };
}

// Validates state, PKCE, nonce and the ID token signature, issuer, audience and expiry
async function exchangeCode({ callbackUrl, state, nonce, codeVerifier }) {
  const configuration = await getConfiguration();

  try {
    const tokens = await client.authorizationCodeGrant(
      configuration,
      callbackUrl,
      {
        pkceCodeVerifier: codeVerifier,
        expectedState: state,
        expectedNonce: nonce,
        idTokenExpected: true,
      },
    );
    return tokens.claims();
  } catch (error) {
    if (isNetworkFailure(error)) {
      throw unavailableError(error);
    }

    if (
      error instanceof client.AuthorizationResponseError ||
      error instanceof client.ResponseBodyError ||
      error instanceof client.ClientError
    ) {
      throw new ValidationError({
        cause: error,
        message: "Não foi possível concluir o login com o Google.",
        action: 'Clique em "Entrar com Google" de novo.',
      });
    }

    throw error;
  }
}

function getRedirectUri() {
  return new URL("/api/v1/sessions/google/callback", process.env.APP_URL).href;
}

function isNetworkFailure(error) {
  return (
    (error instanceof TypeError && error.message === "fetch failed") ||
    error?.name === "TimeoutError" ||
    error?.cause?.name === "TimeoutError"
  );
}

function unavailableError(cause) {
  return new ServiceError({
    cause,
    message: "Serviço de login do Google indisponível no momento.",
  });
}

const oidc = {
  createAuthorizationRequest,
  exchangeCode,
};

export default oidc;
