import "#infra/env.js";
import { PgBoss } from "pg-boss";
import database from "#infra/database.js";
import documents from "#infra/documents.js";
import queue from "#infra/queue.js";
import vision from "#infra/vision.js";
import audit from "#models/audit.js";
import botReview from "#models/bot-review.js";
import contractAction from "#models/contract-action.js";
import contractRefresh from "#models/contract-refresh.js";
import launchRound from "#models/launch-round.js";
import pendency from "#models/pendency.js";
import reading from "#models/reading.js";
import review from "#models/review.js";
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
await signature.failInterrupted();
await contractRefresh.failInterrupted();
await contractAction.failInterrupted();
await audit.failInterrupted();
await botReview.failInterrupted();

// Each queue is asked for a new job this often (infra/queue.js)
const pollingIntervalSeconds = queue.pollingSeconds();

await boss.work(
  queue.names.readings,
  { pollingIntervalSeconds },
  async ([job]) => {
    await reading.collect(job.data.readingId, {
      signal: AbortSignal.any([job.signal, shutdown.signal]),
      sweepAfter: job.data.sweepAfter === true,
    });
  },
);

await boss.work(
  queue.names.signatureSweeps,
  { pollingIntervalSeconds },
  async ([job]) => {
    const signal = AbortSignal.any([job.signal, shutdown.signal]);
    const connection = await signature.run(job.data.sweepId, {
      signal,
      onTheirWay: job.data.onTheirWay === true,
    });

    if (signal.aborted) {
      return;
    }

    // The nightly sweep: the audit of the registrations comes last, with the sweep over. The launch
    // round's: the bot's opinion of the contracts on their way, with the chats and the signatures just
    // read and the registrations as the latest audit left them.
    if (job.data.auditAfter === true) {
      await audit.requestAfterSweep(connection);
    } else if (job.data.onTheirWay === true && connection) {
      await review.recordAll();
    }
  },
);

await boss.work(
  queue.names.contractRefreshes,
  { pollingIntervalSeconds },
  async ([job]) => {
    // A click reads the chat and the signature whatever the contract's status: the menu shows them
    await contractRefresh.run(job.data.refreshId, { onTheirWay: true });
  },
);

// One change in the source system at a time (pg-boss hands one job at a time to each queue's worker)
await boss.work(
  queue.names.contractActions,
  { pollingIntervalSeconds },
  async ([job]) => {
    await contractAction.run(job.data.actionId, {
      signal: AbortSignal.any([job.signal, shutdown.signal]),
    });
  },
);

await boss.work(
  queue.names.auditRuns,
  { pollingIntervalSeconds },
  async ([job]) => {
    const signal = AbortSignal.any([job.signal, shutdown.signal]);
    // Only the worker reads the attached documents: the reader stays out of the app's pages
    await audit.run(job.data.runId, { signal, documents, vision });

    // With the registrations just read, the bot's opinion of each contract on its way is kept
    if (!signal.aborted) {
      await review.recordAll();
    }
  },
);

// The contracts sent to the review bot from its page, one at a time; the attachments are read here too
await boss.work(
  queue.names.botReviews,
  { pollingIntervalSeconds },
  async ([job]) => {
    await botReview.drain({
      signal: AbortSignal.any([job.signal, shutdown.signal]),
      documents,
      vision,
    });
  },
);

// The ones left waiting when the worker stopped go on now
if (await botReview.hasQueued()) {
  await boss.send(queue.names.botReviews, {});
}

// Once a night: a reading, the chats of the contracts with a pendência and of the ones on their way, a
// signature sweep of the same contracts, then the audit of the registrations and the bot's opinions
await boss.work(
  queue.names.nightlyRefresh,
  { pollingIntervalSeconds },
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

// During a launch: a reading of the cities in their launch, and a sweep of their signatures after it
await boss.work(
  queue.names.launchRound,
  { pollingIntervalSeconds },
  async () => {
    try {
      const round = await launchRound.start();

      console.log(
        round.reading
          ? `[worker] launch round: reading ${round.reading.id} of cities ${round.cities.join(", ")}`
          : `[worker] launch round skipped: ${round.skipped === "busy" ? `a reading or a sweep is on its way (cities ${round.cities.join(", ")})` : "no city in its launch"}`,
      );
    } catch (error) {
      console.error(`[worker] launch round failed: ${error.message}`);
    }
  },
);

const round = await queue.scheduleLaunchRound(boss);
console.log(
  round ? `[worker] launch round at ${round}` : "[worker] launch round off",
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
