import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import retry from "async-retry";
import database from "#infra/database.js";

const execFileAsync = promisify(execFile);

async function waitForAllServices() {
  await waitForWebServer();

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
  await database.query(
    "DROP SCHEMA IF EXISTS pgboss CASCADE; DROP SCHEMA public CASCADE; CREATE SCHEMA public;",
  );
}

async function runPendingMigrations() {
  const response = await fetch("http://localhost:3000/api/v1/migrations", {
    method: "POST",
  });

  if (![200, 201].includes(response.status)) {
    throw new Error(`Migrations returned ${response.status}`);
  }
}

async function requestReading() {
  const response = await fetch("http://localhost:3000/api/v1/readings", {
    method: "POST",
  });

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
    const response = await fetch(`http://localhost:3000/api/v1/readings/${id}`);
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
  const response = await fetch("http://localhost:3000/api/v1/sheet-syncs", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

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
    { method: "POST" },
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
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ source_code: sourceCode }),
    },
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
