import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { promisify } from "node:util";
import retry from "async-retry";
import database from "#infra/database.js";
import authorization from "#models/authorization.js";
import session from "#models/session.js";
import user from "#models/user.js";

const execFileAsync = promisify(execFile);

// Mailpit, from infra/compose.yaml, keeps the emails the app sends
const EMAIL_API = "http://127.0.0.1:8025/api/v1";

async function waitForAllServices() {
  await waitForWebServer();
  await waitForEmailServer();

  async function waitForEmailServer() {
    return retry(
      async () => {
        const response = await fetch(`${EMAIL_API}/messages`);

        if (response.status !== 200) {
          throw new Error(`Email server returned ${response.status}`);
        }
      },
      { retries: 100, maxTimeout: 1000 },
    );
  }

  async function waitForWebServer() {
    return retry(fetchStatusPage, {
      retries: 100,
      maxTimeout: 1000,
    });

    async function fetchStatusPage() {
      const response = await fetch("http://localhost:3000/api/v1/status");

      if (response.status !== 200) {
        throw new Error(`Status page returned ${response.status}`);
      }
    }
  }
}

async function clearDatabase() {
  accounts = {};
  await database.query(
    "DROP SCHEMA IF EXISTS pgboss CASCADE; DROP SCHEMA public CASCADE; CREATE SCHEMA public;",
  );
}

// The migrations route needs an administrator, so the tests run the same script as npm run migrations:up
async function runPendingMigrations() {
  await execFileAsync(process.execPath, ["infra/scripts/run-migrations.js"]);
}

// Undoes the newest migration, so that an administrator has one to run. node-pg-migrate loads only
// as an ES module, which Jest does not, so a node of its own runs it.
async function rollbackLastMigration() {
  await execFileAsync(process.execPath, [
    "--input-type=module",
    "--eval",
    `import "#infra/env.js";
    import { resolve } from "node:path";
    import { runner } from "node-pg-migrate";
    await runner({
      databaseUrl: process.env.DATABASE_URL,
      dir: resolve("infra", "migrations"),
      direction: "down",
      count: 1,
      migrationsTable: "pgmigrations",
      log: () => {},
    });`,
  ]);
}

// A user as the sign-up creates it: waiting for the activation link
async function createUser(input = {}) {
  const name = input.username ?? `user-${randomUUID().slice(0, 8)}`;

  return user.create({
    username: name,
    email: input.email ?? `${name}@example.com`,
    password: input.password ?? "valid-password",
  });
}

async function activateUser(pendingUser) {
  return user.setFeatures(pendingUser.id, authorization.features.activated);
}

async function addFeaturesToUser(someUser, features) {
  return user.addFeatures(someUser.id, features);
}

// The cookie header of a new session for the user. The name is the one in infra/cookies.js, which
// Jest cannot load: the cookie package is an ES module only.
async function createSession(someUser) {
  const { session: created, token } = await session.create(someUser.id);
  return {
    session: created,
    token,
    cookie: `session_id=${token}`,
  };
}

// An activated user with a session, with extra features when asked: { user, token, cookie }
async function createAuthenticatedUser({ features = [], ...input } = {}) {
  let created = await activateUser(await createUser(input));

  if (features.length > 0) {
    created = await addFeaturesToUser(created, features);
  }

  return { user: created, ...(await createSession(created)) };
}

// The accounts the tests use to call the protected routes, made once per file: an activated reviewer,
// one who may also write in the review spreadsheet, and an administrator
let accounts = {};

async function withSession(username, features, options) {
  accounts[username] ??= await createAuthenticatedUser({ username, features });

  return {
    ...options,
    headers: { ...options.headers, cookie: accounts[username].cookie },
  };
}

async function asOperator(options = {}) {
  return withSession("operador", [], options);
}

async function asSheetWriter(options = {}) {
  return withSession("gravador", ["write:review_sheet"], options);
}

async function asAdministrator(options = {}) {
  return withSession(
    "administrador",
    authorization.features.privileged,
    options,
  );
}

// What the app answers to a user without the feature
function forbidden(feature) {
  return {
    name: "ForbiddenError",
    message: "Você não tem permissão para fazer isto.",
    action: `É preciso a permissão "${feature}". Peça a um administrador do Terene.`,
    status_code: 403,
  };
}

async function deleteAllEmails() {
  const response = await fetch(`${EMAIL_API}/messages`, { method: "DELETE" });

  if (response.status !== 200) {
    throw new Error(`Email server returned ${response.status}`);
  }
}

// The newest email, with its plain text, or null when none arrived
async function getLastEmail() {
  const response = await fetch(`${EMAIL_API}/message/latest`);

  if (response.status === 404) {
    return null;
  }

  const message = await response.json();

  return {
    from: message.From.Address,
    to: message.To.map((recipient) => recipient.Address),
    subject: message.Subject,
    text: message.Text,
  };
}

async function requestReading() {
  const response = await fetch(
    "http://localhost:3000/api/v1/readings",
    await asOperator({
      method: "POST",
    }),
  );

  if (response.status !== 201) {
    throw new Error(`Reading request returned ${response.status}`);
  }

  return response.json();
}

// Waits until the worker finishes the reading, however it ends, and the chats it reads after the list
async function waitForReading(id) {
  return retry(fetchReading, {
    retries: 120,
    minTimeout: 250,
    factor: 1,
  });

  async function fetchReading() {
    const response = await fetch(
      `http://localhost:3000/api/v1/readings/${id}`,
      await asOperator(),
    );
    const reading = await response.json();

    if (["queued", "running"].includes(reading.status)) {
      throw new Error(`Reading is still ${reading.status}`);
    }

    if (reading.chat_total !== null && reading.chat_finished_at === null) {
      throw new Error("Reading is still reading the chats");
    }

    return reading;
  }
}

async function requestSheetSync(body) {
  const response = await fetch(
    "http://localhost:3000/api/v1/sheet-syncs",
    // Writing needs its own feature
    await (body?.mode === "write" ? asSheetWriter : asOperator)({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );

  if (response.status !== 201) {
    throw new Error(`Sheet sync request returned ${response.status}`);
  }

  return response.json();
}

// Waits until the worker finishes the comparison with the spreadsheet, however it ends
async function waitForSheetSync(id) {
  return retry(fetchSheetSync, {
    retries: 120,
    minTimeout: 250,
    factor: 1,
  });

  async function fetchSheetSync() {
    const response = await fetch(
      `http://localhost:3000/api/v1/sheet-syncs/${id}`,
      await asOperator(),
    );
    const sync = await response.json();

    if (["queued", "running"].includes(sync.status)) {
      throw new Error(`Sheet sync is still ${sync.status}`);
    }

    return sync;
  }
}

async function requestSignatureSweep() {
  const response = await fetch(
    "http://localhost:3000/api/v1/signature-sweeps",
    await asOperator({ method: "POST" }),
  );

  if (response.status !== 201) {
    throw new Error(`Signature sweep request returned ${response.status}`);
  }

  return response.json();
}

// Waits until the worker finishes the sweep over the signatures, however it ends
async function waitForSignatureSweep(id) {
  return retry(fetchSweep, {
    retries: 120,
    minTimeout: 250,
    factor: 1,
  });

  async function fetchSweep() {
    const response = await fetch(
      `http://localhost:3000/api/v1/signature-sweeps/${id}`,
      await asOperator(),
    );
    const sweep = await response.json();

    if (["queued", "running"].includes(sweep.status)) {
      throw new Error(`Signature sweep is still ${sweep.status}`);
    }

    return sweep;
  }
}

async function requestContractRefresh(sourceCode) {
  const response = await fetch(
    "http://localhost:3000/api/v1/contract-refreshes",
    await asOperator({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ source_code: sourceCode }),
    }),
  );

  if (response.status !== 201) {
    throw new Error(`Contract refresh request returned ${response.status}`);
  }

  return response.json();
}

// Waits until the worker finishes reading the contract again, however it ends
async function waitForContractRefresh(id) {
  return retry(fetchRefresh, {
    retries: 120,
    minTimeout: 250,
    factor: 1,
  });

  async function fetchRefresh() {
    const response = await fetch(
      `http://localhost:3000/api/v1/contract-refreshes/${id}`,
      await asOperator(),
    );
    const refresh = await response.json();

    if (["queued", "running"].includes(refresh.status)) {
      throw new Error(`Contract refresh is still ${refresh.status}`);
    }

    return refresh;
  }
}

async function stopDatabase() {
  await compose("stop", "database");
}

async function startDatabase() {
  await compose("up", "--detach", "--wait", "--wait-timeout", "60", "database");
}

async function compose(...args) {
  await execFileAsync("docker", [
    "compose",
    "--file",
    "infra/compose.yaml",
    ...args,
  ]);
}

// `env` replaces settings for this worker only: an empty value stands for a setting left out
async function startWorker({ env } = {}) {
  const worker = spawn(process.execPath, ["worker/index.js"], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...env },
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
  rollbackLastMigration,
  createUser,
  activateUser,
  addFeaturesToUser,
  createSession,
  createAuthenticatedUser,
  asOperator,
  asSheetWriter,
  asAdministrator,
  forbidden,
  deleteAllEmails,
  getLastEmail,
  requestReading,
  waitForReading,
  requestSheetSync,
  waitForSheetSync,
  requestSignatureSweep,
  waitForSignatureSweep,
  requestContractRefresh,
  waitForContractRefresh,
  stopDatabase,
  startDatabase,
  startWorker,
  stopWorker,
};

export default orchestrator;
