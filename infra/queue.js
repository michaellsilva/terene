import { PgBoss } from "pg-boss";
import { ServiceError } from "#infra/errors.js";

// The worker's queues. The worker creates them when it starts, and the app creates them again before
// sending a job, which does nothing when they already exist.
const QUEUES = {
  // A reading makes its own passes and retries, so pg-boss never runs it a second time
  readings: { retryLimit: 0, expireInSeconds: 600 },
};

async function createQueues(boss) {
  for (const [name, options] of Object.entries(QUEUES)) {
    await boss.createQueue(name, options);
  }
}

// The app sends a job only when someone asks for a reading, so each call opens and closes its own
// connection. A long-lived instance would also outlive `orchestrator.clearDatabase()` in the tests.
async function send(name, data) {
  const boss = new PgBoss({
    connectionString: process.env.DATABASE_URL,
    supervise: false,
    schedule: false,
    registerInstance: false,
    max: 2,
  });
  boss.on("error", (error) => console.error("[queue]", error));

  let started = false;

  try {
    await boss.start();
    started = true;
    await boss.createQueue(name, QUEUES[name]);

    return await boss.send(name, data);
  } catch (error) {
    throw new ServiceError({
      cause: error,
      message: "Erro ao pôr o trabalho na fila do worker.",
    });
  } finally {
    if (started) {
      await boss.stop({ graceful: false, timeout: 5_000 });
    }
  }
}

const queue = {
  names: { readings: "readings" },
  createQueues,
  send,
};

export default queue;
