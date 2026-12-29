import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { resolve } from "node:path";
import { promisify } from "node:util";
import retry from "async-retry";
import { runner } from "node-pg-migrate";
import database from "#infra/database.js";
import queue from "#infra/queue.js";
import authorization from "#models/authorization.js";
import session from "#models/session.js";
import user from "#models/user.js";

const execFileAsync = promisify(execFile);

// The address of the app's server, in the lane of this test file (tests/lanes.js)
const origin = process.env.APP_ORIGIN;
// How often a test asks whether the worker finished a job, and for how long it waits: the options of
// async-retry, for the waits here and in the tests
const ASK_EVERY_MS = 100;
const waitingFor = (seconds) => ({
  retries: Math.ceil((seconds * 1000) / ASK_EVERY_MS),
  minTimeout: ASK_EVERY_MS,
  factor: 1,
});
// Mailpit, from infra/compose.yaml, keeps the emails the app sends
const EMAIL_API = process.env.EMAIL_API_URL;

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
      const response = await fetch(`${origin}/api/v1/status`);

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

// Undoes the newest migration, so that an administrator has one to run
async function rollbackLastMigration() {
  await runner({
    databaseUrl: process.env.DATABASE_URL,
    dir: resolve("infra", "migrations"),
    direction: "down",
    count: 1,
    migrationsTable: "pgmigrations",
    log: () => {},
  });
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

// The cookie header of a new session for the user, with the name in infra/cookies.js
async function createSession(someUser) {
  const { session: created, token } = await session.create(someUser.id);
  return {
    session: created,
    token,
    cookie: `session_id=${token}`,
  };
}

// An activated user with a session, with extra features when asked: { user, token, cookie }. It sees
// every city unless cities lists the codes it sees; a real account starts with none.
async function createAuthenticatedUser({
  features = [],
  cities = null,
  ...input
} = {}) {
  let created = await activateUser(await createUser(input));

  if (features.length > 0) {
    created = await addFeaturesToUser(created, features);
  }

  created = await user.updatePermissions(created.username, { cities });

  return { user: created, ...(await createSession(created)) };
}

// The accounts the tests use to call the protected routes, made once per file: an activated reviewer
// who sees every city, may search the source system and sees the attendants, as the accounts made
// before "Vê atendentes" do, and an administrator
let accounts = {};

async function withSession(username, features, options) {
  accounts[username] ??= await createAuthenticatedUser({ username, features });

  return {
    ...options,
    headers: { ...options.headers, cookie: accounts[username].cookie },
  };
}

async function asOperator(options = {}) {
  return withSession(
    "operador",
    [...authorization.features.search, ...authorization.features.reviewer],
    options,
  );
}

async function asAdministrator(options = {}) {
  return withSession(
    "administrador",
    authorization.features.privileged,
    options,
  );
}

// An account that may change contracts in the source system and sees the attendants, to direct a
// contract to one of them, and nothing else beyond reading
async function asApprover(options = {}) {
  return withSession(
    "aprovador",
    [...authorization.features.write, ...authorization.features.reviewer],
    options,
  );
}

// Who hands out the contracts: changes them, sees the attendants and has the queue read again
async function asDistributor(options = {}) {
  return withSession(
    "distribuidor",
    [
      ...authorization.features.write,
      ...authorization.features.reviewer,
      ...authorization.features.search,
    ],
    options,
  );
}

// An administrator who may also change contracts in the source system: who follows the bot attending
// a contract and gives the go-ahead for each of its steps
async function asWritingAdministrator(options = {}) {
  return withSession(
    "administrador.escrita",
    [...authorization.features.privileged, ...authorization.features.write],
    options,
  );
}

// What the app answers to a user without the feature
function forbidden(feature) {
  return {
    name: "ForbiddenError",
    message: "Você não tem permissão para fazer isto.",
    action: `É preciso a permissão "${feature}". Peça a um administrador.`,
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

// Asks for a "forgot my password" link as the page does, from its own address so the limit of the
// tests' address is left alone, and gives back the token in the email's link
async function requestPasswordReset(email) {
  await deleteAllEmails();
  const response = await fetch(`${origin}/api/v1/password-resets`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-forwarded-for": `198.18.${Math.floor(Math.random() * 256)}.${Math.floor(Math.random() * 256)}`,
    },
    body: JSON.stringify({ email }),
  });

  if (response.status !== 201) {
    throw new Error(`Password reset request returned ${response.status}`);
  }

  const sent = await getLastEmail();
  return sent?.text.match(/\/recuperar-senha\/([\w-]{64})$/m)?.[1];
}

async function requestReading() {
  const response = await fetch(
    `${origin}/api/v1/readings`,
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
  return retry(fetchReading, waitingFor(30));

  async function fetchReading() {
    const response = await fetch(
      `${origin}/api/v1/readings/${id}`,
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

async function requestSignatureSweep() {
  const response = await fetch(
    `${origin}/api/v1/signature-sweeps`,
    await asOperator({ method: "POST" }),
  );

  if (response.status !== 201) {
    throw new Error(`Signature sweep request returned ${response.status}`);
  }

  return response.json();
}

// Waits until the worker finishes the sweep over the signatures, however it ends
async function waitForSignatureSweep(id) {
  return retry(fetchSweep, waitingFor(30));

  async function fetchSweep() {
    const response = await fetch(
      `${origin}/api/v1/signature-sweeps/${id}`,
      await asOperator(),
    );
    const sweep = await response.json();

    if (["queued", "running"].includes(sweep.status)) {
      throw new Error(`Signature sweep is still ${sweep.status}`);
    }

    return sweep;
  }
}

// Contracts on their way sent to the review bot, which reads each one again with its registration and
// keeps its opinion: gives the bot's queue once nothing waits in it
async function checkWithBot(sourceCodes) {
  const response = await fetch(
    `${origin}/api/v1/bot-reviews`,
    await asAdministrator({
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source_codes: sourceCodes }),
    }),
  );

  if (response.status !== 201) {
    throw new Error(`Bot review request returned ${response.status}`);
  }

  return retry(async () => {
    const answer = await fetch(
      `${origin}/api/v1/bot-reviews`,
      await asAdministrator(),
    );
    const body = await answer.json();

    if (
      body.reviews.some(({ status }) => ["queued", "running"].includes(status))
    ) {
      throw new Error("The bot is still checking");
    }

    return body;
  }, waitingFor(60));
}

// The audit is asked for by an administrator, who is the one who sees it: the contracts approved today
async function requestAuditRun() {
  const response = await fetch(
    `${origin}/api/v1/audit-runs`,
    await asAdministrator({ method: "POST" }),
  );

  if (response.status !== 201) {
    throw new Error(`Audit run request returned ${response.status}`);
  }

  return response.json();
}

// Waits until the worker finishes the audit run, however it ends, and its job, which may still be writing
// after the run ends: a test that cleans the tables next would meet them half written
async function waitForAuditRun(id) {
  return retry(fetchRun, waitingFor(30));

  async function fetchRun() {
    const response = await fetch(
      `${origin}/api/v1/audit-runs/${id}`,
      await asAdministrator(),
    );
    const run = await response.json();

    if (["queued", "running"].includes(run.status)) {
      throw new Error(`Audit run is still ${run.status}`);
    }

    const job = await database.query({
      text: "SELECT 1 FROM pgboss.job WHERE name = $1 AND data->>'runId' = $2 AND state IN ('created', 'retry', 'active');",
      values: [queue.names.auditRuns, String(id)],
    });

    if (job.rows.length > 0) {
      throw new Error("The worker is still on the audit run's job");
    }

    return run;
  }
}

async function requestContractRefresh(sourceCode) {
  const response = await fetch(
    `${origin}/api/v1/contract-refreshes`,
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
  return retry(fetchRefresh, waitingFor(30));

  async function fetchRefresh() {
    const response = await fetch(
      `${origin}/api/v1/contract-refreshes/${id}`,
      await asOperator(),
    );
    const refresh = await response.json();

    if (["queued", "running"].includes(refresh.status)) {
      throw new Error(`Contract refresh is still ${refresh.status}`);
    }

    return refresh;
  }
}

// Reads the review queue again: of some cities, by their names, or of every city. With forDistribution,
// what a distribution needs too, which only whoever may ask for one can do; the one another did a moment
// ago may come back.
async function requestQueueRefresh(
  cities = null,
  { forDistribution = false } = {},
) {
  const as = forDistribution ? asDistributor : asOperator;
  const response = await fetch(
    `${origin}/api/v1/review-queue-refreshes`,
    await as({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ...(cities && { cities }),
        ...(forDistribution && { for_distribution: true }),
      }),
    }),
  );

  if (response.status !== 201) {
    throw new Error(
      `Queue refresh request returned ${response.status}: ${await response.text()}`,
    );
  }

  return response.json();
}

// Waits until the worker finishes the refresh of the queue, however it ends
async function waitForQueueRefresh(id) {
  return retry(fetchRefresh, waitingFor(30));

  async function fetchRefresh() {
    const response = await fetch(
      `${origin}/api/v1/review-queue-refreshes/${id}`,
      await asOperator(),
    );
    const refresh = await response.json();

    if (["queued", "running"].includes(refresh.status)) {
      throw new Error(`Queue refresh is still ${refresh.status}`);
    }

    return refresh;
  }
}

// options: what the action takes besides the contract, as the API reads them ({ assignee: 501 },
// { then_collect: true })
async function requestContractAction(
  sourceCode,
  action,
  statusSeen,
  options = {},
) {
  const response = await fetch(
    `${origin}/api/v1/contract-actions`,
    await asApprover({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        source_code: sourceCode,
        action,
        status_seen: statusSeen,
        ...options,
      }),
    }),
  );

  if (response.status !== 201) {
    throw new Error(
      `Contract action request returned ${response.status}: ${await response.text()}`,
    );
  }

  return response.json();
}

// Waits until the worker finishes the action, however it ends
async function waitForContractAction(id) {
  return retry(fetchAction, waitingFor(40));

  async function fetchAction() {
    const response = await fetch(
      `${origin}/api/v1/contract-actions/${id}`,
      await asApprover(),
    );
    const action = await response.json();

    if (["queued", "running", "waiting"].includes(action.status)) {
      throw new Error(`Contract action is still ${action.status}`);
    }

    return action;
  }
}

// Hands out the cities' contracts awaiting review among the people of those codes
async function requestDistribution(cities, people, options = {}) {
  const response = await fetch(
    `${origin}/api/v1/contract-distributions`,
    await asApprover({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cities, people, ...options }),
    }),
  );

  if (response.status !== 201) {
    throw new Error(
      `Distribution request returned ${response.status}: ${await response.text()}`,
    );
  }

  return response.json();
}

// Waits until the worker finishes the last contract of the distribution, however each one ends
async function waitForDistribution(id) {
  return retry(fetchDistribution, waitingFor(60));

  async function fetchDistribution() {
    const response = await fetch(
      `${origin}/api/v1/contract-distributions/${id}`,
      await asApprover(),
    );
    const distribution = await response.json();

    if (distribution.status !== "done") {
      throw new Error(`Distribution is still ${distribution.status}`);
    }

    return distribution;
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

// The job pg-boss sends on its own when the cron comes, since a test cannot wait for 3:00
async function sendNightlyJob() {
  await queue.send(queue.names.nightlyRefresh, null);
}

// The job pg-boss sends at each time of the launch round (LAUNCH_ROUND_CRON is empty in the tests)
async function sendLaunchRoundJob() {
  await queue.send(queue.names.launchRound, null);
}

// The job pg-boss sends at each time of the queue round (off in the tests, with no REVIEW_QUEUE_CRON), as
// if on that day: a business day, so the tests pass on a holiday too
async function sendQueueRoundJob(day = "2026-12-22") {
  await queue.send(queue.names.reviewQueueRound, { day });
}

// The job pg-boss sends at each time of the bot's day, which is off without BOT_ATTENDANCE_CRON
async function sendBotPickJob() {
  await queue.send(queue.names.botPicks, null);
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

  // Everything the worker wrote so far, to check that something never reaches its log
  worker.readOutput = () => output;

  return worker;
}

async function stopWorker(worker) {
  const exited = once(worker, "exit");
  worker.kill("SIGTERM");
  const [exitCode] = await exited;
  return exitCode;
}

const orchestrator = {
  origin,
  waitForAllServices,
  waitingFor,
  clearDatabase,
  runPendingMigrations,
  rollbackLastMigration,
  createUser,
  activateUser,
  addFeaturesToUser,
  createSession,
  createAuthenticatedUser,
  asOperator,
  asAdministrator,
  asApprover,
  asDistributor,
  asWritingAdministrator,
  forbidden,
  deleteAllEmails,
  getLastEmail,
  requestPasswordReset,
  requestReading,
  waitForReading,
  requestSignatureSweep,
  waitForSignatureSweep,
  requestContractRefresh,
  waitForContractRefresh,
  requestQueueRefresh,
  waitForQueueRefresh,
  requestContractAction,
  waitForContractAction,
  requestDistribution,
  waitForDistribution,
  checkWithBot,
  requestAuditRun,
  waitForAuditRun,
  sendNightlyJob,
  sendLaunchRoundJob,
  sendQueueRoundJob,
  sendBotPickJob,
  stopDatabase,
  startDatabase,
  startWorker,
  stopWorker,
};

export default orchestrator;
