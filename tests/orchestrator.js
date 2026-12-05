import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { promisify } from "node:util";
import retry from "async-retry";
import database from "#infra/database.js";

const execFileAsync = promisify(execFile);

const WEB_SERVER_URL = "http://localhost:3000";

async function waitForAllServices() {
  await waitForWebServer();
  await waitForIdentityProvider();

  async function waitForWebServer() {
    return retry(fetchStatusPage, {
      retries: 100,
      maxTimeout: 1000,
    });

    async function fetchStatusPage() {
      const response = await fetch(`${WEB_SERVER_URL}/api/v1/status`);

      if (response.status !== 200) {
        throw new Error(`Status page returned ${response.status}`);
      }
    }
  }
}

async function waitForIdentityProvider() {
  return retry(fetchDiscoveryDocument, {
    retries: 100,
    maxTimeout: 1000,
  });

  async function fetchDiscoveryDocument() {
    const response = await fetch(
      `${process.env.GOOGLE_OIDC_ISSUER}/.well-known/openid-configuration`,
    );

    if (response.status !== 200) {
      throw new Error(`Identity provider returned ${response.status}`);
    }
  }
}

async function clearDatabase() {
  await database.query(
    "DROP SCHEMA IF EXISTS pgboss CASCADE; DROP SCHEMA public CASCADE; CREATE SCHEMA public;",
  );
}

// Same script as `npm run migrations:up`. The endpoint needs an admin session, and a session
// needs the tables these migrations create.
async function runPendingMigrations() {
  await execFileAsync(process.execPath, ["infra/scripts/run-migrations.js"]);
}

async function stopDatabase() {
  await compose("stop", "database");
}

async function startDatabase() {
  await compose("up", "--detach", "--wait", "--wait-timeout", "60", "database");
}

async function stopIdentityProvider() {
  await compose("stop", "oidc");
}

async function startIdentityProvider() {
  await compose("up", "--detach", "--wait", "--wait-timeout", "60", "oidc");
  await waitForIdentityProvider();
}

async function compose(...args) {
  await execFileAsync("docker", [
    "compose",
    "--file",
    "infra/compose.yaml",
    ...args,
  ]);
}

// Google sign-in, step by step, through the app and the local OIDC server in infra/compose.yaml

async function startGoogleLogin() {
  const response = await fetch(`${WEB_SERVER_URL}/api/v1/sessions/google`, {
    redirect: "manual",
  });

  if (response.status !== 302) {
    throw new Error(`Login start returned ${response.status}`);
  }

  return {
    authorizeUrl: response.headers.get("location"),
    loginState: getCookie(response, "login_state").value,
  };
}

// Fills in the identity provider's login form. Usernames that are not "@example.com" emails skip the
// claims mapping in infra/oidc-server.json, so the claims sent here are the ones in the ID token.
async function loginAtIdentityProvider(
  authorizeUrl,
  { email, name = email, hostedDomain = "example.com", emailVerified = true },
) {
  const claims = { email, email_verified: emailVerified, name };

  if (hostedDomain) {
    claims.hd = hostedDomain;
  }

  const response = await fetch(authorizeUrl, {
    method: "POST",
    redirect: "manual",
    body: new URLSearchParams({
      username: googleSubFor(email),
      claims: JSON.stringify(claims),
    }),
  });

  if (response.status !== 302) {
    throw new Error(`Identity provider login returned ${response.status}`);
  }

  return response.headers.get("location");
}

async function followCallback(callbackUrl, loginState) {
  return fetch(callbackUrl, {
    redirect: "manual",
    headers: loginState ? { cookie: `login_state=${loginState}` } : {},
  });
}

async function signInWithGoogle(account) {
  const { authorizeUrl, loginState } = await startGoogleLogin();
  const callbackUrl = await loginAtIdentityProvider(authorizeUrl, account);
  const response = await followCallback(callbackUrl, loginState);

  return {
    response,
    sessionToken: getCookie(response, "session_id")?.value,
  };
}

// A stable Google account id per email, like the real "sub" claim
function googleSubFor(email) {
  return `google-${createHash("sha256").update(email).digest("hex").slice(0, 21)}`;
}

async function expireSession(sessionToken) {
  await database.query({
    text: "UPDATE sessions SET expires_at = now() - interval '1 second' WHERE token_hash = $1;",
    values: [createHash("sha256").update(sessionToken).digest("hex")],
  });
}

async function expireLoginAttempts() {
  await database.query(
    "UPDATE login_attempts SET expires_at = now() - interval '1 second';",
  );
}

function getCookie(response, name) {
  return response.headers
    .getSetCookie()
    .map(parseSetCookie)
    .find((cookie) => cookie.name === name);
}

function parseSetCookie(header) {
  const [pair, ...attributes] = header.split(";").map((part) => part.trim());
  const separator = pair.indexOf("=");
  const cookie = {
    name: pair.slice(0, separator),
    value: pair.slice(separator + 1),
  };

  for (const attribute of attributes) {
    const [key, ...value] = attribute.split("=");
    cookie[key.toLowerCase()] = value.length > 0 ? value.join("=") : true;
  }

  return cookie;
}

async function startWorker() {
  const worker = spawn(process.execPath, ["worker/index.js"], {
    stdio: ["ignore", "pipe", "pipe"],
  });

  let output = "";
  const collect = (chunk) => {
    output += chunk;
  };
  worker.stdout.on("data", collect);
  worker.stderr.on("data", collect);

  await new Promise((resolve, reject) => {
    const onData = () => {
      if (output.includes("[worker] started")) {
        worker.stdout.off("data", onData);
        worker.off("exit", onExit);
        resolve();
      }
    };
    const onExit = (code) => {
      reject(new Error(`Worker exited with code ${code}:\n${output}`));
    };
    worker.stdout.on("data", onData);
    worker.once("exit", onExit);
  });

  return worker;
}

async function stopWorker(worker) {
  const exited = once(worker, "exit");
  worker.kill("SIGTERM");
  const [exitCode] = await exited;
  return exitCode;
}

const orchestrator = {
  waitForAllServices,
  clearDatabase,
  runPendingMigrations,
  stopDatabase,
  startDatabase,
  stopIdentityProvider,
  startIdentityProvider,
  startGoogleLogin,
  loginAtIdentityProvider,
  followCallback,
  signInWithGoogle,
  expireSession,
  expireLoginAttempts,
  getCookie,
  parseSetCookie,
  startWorker,
  stopWorker,
};

export default orchestrator;
