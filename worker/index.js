import "#infra/env.js";
import { PgBoss } from "pg-boss";
import database from "#infra/database.js";
import queue from "#infra/queue.js";
import contractRefresh from "#models/contract-refresh.js";
import pendency from "#models/pendency.js";
import reading from "#models/reading.js";
import reviewSheet from "#models/review-sheet.js";
import signature from "#models/signature.js";

// The worker's queue lives for hours, with its maintenance and schedules: it takes the direct connection
const boss = new PgBoss(database.directUrl());
// Long jobs stop between two calls to the external system when the worker shuts down
const shutdown = new AbortController();

boss.on("error", (error) => {
  console.error("[worker] pg-boss error:", error);
});

await boss.start();
await queue.createQueues(boss);
await reading.failInterrupted();
await pendency.failInterrupted();
await reviewSheet.failInterrupted();
await signature.failInterrupted();
await contractRefresh.failInterrupted();

await boss.work(
  queue.names.readings,
  { pollingIntervalSeconds: 1 },
  async ([job]) => {
    await reading.collect(job.data.readingId, {
      signal: AbortSignal.any([job.signal, shutdown.signal]),
      sweepAfter: job.data.sweepAfter === true,
    });
  },
);

await boss.work(
  queue.names.sheetSyncs,
  { pollingIntervalSeconds: 1 },
  async ([job]) => {
    await reviewSheet.run(job.data.syncId);
  },
);

await boss.work(
  queue.names.signatureSweeps,
  { pollingIntervalSeconds: 1 },
  async ([job]) => {
    await signature.run(job.data.sweepId, {
      signal: AbortSignal.any([job.signal, shutdown.signal]),
    });
  },
);

await boss.work(
  queue.names.contractRefreshes,
  { pollingIntervalSeconds: 1 },
  async ([job]) => {
    await contractRefresh.run(job.data.refreshId);
  },
);

// Once a night: a reading, the chats of the contracts with a pendência, then a signature sweep
await boss.work(
  queue.names.nightlyRefresh,
  { pollingIntervalSeconds: 1 },
  async () => {
    await reading.request({ sweepAfter: true });
  },
);

const nightly = await queue.scheduleNightly(boss);
console.log(
  nightly
    ? `[worker] nightly reading at ${nightly}`
    : "[worker] nightly reading off",
);

console.log("[worker] started");

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => stop(signal));
}

async function stop(signal) {
  console.log(`[worker] ${signal} received, stopping`);
  shutdown.abort();
  await boss.stop({ graceful: true, timeout: 30_000 });
  console.log("[worker] stopped");
}
