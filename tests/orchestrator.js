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

// Waits until the worker finishes the reading, however it ends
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

    return reading;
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
  requestReading,
  waitForReading,
  stopDatabase,
  startDatabase,
  startWorker,
  stopWorker,
};

export default orchestrator;
