import "#infra/env.js";
import { PgBoss } from "pg-boss";
import queue from "#infra/queue.js";
import reading from "#models/reading.js";

const boss = new PgBoss(process.env.DATABASE_URL);

boss.on("error", (error) => {
  console.error("[worker] pg-boss error:", error);
});

await boss.start();
await queue.createQueues(boss);
await reading.failInterrupted();

await boss.work(
  queue.names.readings,
  { pollingIntervalSeconds: 1 },
  async ([job]) => {
    await reading.collect(job.data.readingId);
  },
);

console.log("[worker] started");

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => stop(signal));
}

async function stop(signal) {
  console.log(`[worker] ${signal} received, stopping`);
  await boss.stop({ graceful: true, timeout: 30_000 });
  console.log("[worker] stopped");
}
