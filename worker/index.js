import "#infra/env.js";
import { PgBoss } from "pg-boss";
import database from "#infra/database.js";
import documents from "#infra/documents.js";
import queue from "#infra/queue.js";
import source from "#infra/source.js";
import vision from "#infra/vision.js";
import audit from "#models/audit.js";
import botAttendance from "#models/bot-attendance.js";
import botReview from "#models/bot-review.js";
import contractAction from "#models/contract-action.js";
import contractRefresh from "#models/contract-refresh.js";
import launchRound from "#models/launch-round.js";
import pendency from "#models/pendency.js";
import reading from "#models/reading.js";
import review from "#models/review.js";
import reviewQueue from "#models/review-queue.js";
import signature from "#models/signature.js";
import sourceLimit from "#models/source-limit.js";
import workerPause from "#models/worker-pause.js";

// The worker's queue lives for hours, with its maintenance and schedules: it takes the direct connection
const boss = new PgBoss({
  connectionString: database.directUrl(),
  // An option of pg, which pg-boss hands to its connections
  query_timeout: queue.queryTimeoutSeconds() * 1_000,
});
// Long jobs stop between two calls to the external system when the worker shuts down
const shutdown = new AbortController();
// The panic button of the status page is looked at this often; while it is pressed, what runs stops
// before its next request to the source system and nothing new reaches it (models/worker-pause.js)
const PAUSE_CHECK_MS = 2_000;
// Why the bot picked no contract at one of its times (models/bot-attendance.js)
const PICK_SKIPS = {
  writes_off: "the source system's writes are off",
  limit: "it already took the day's limit of contracts",
  busy: "it already has a contract in its hands",
  none: "no contract awaiting review it has not attended yet",
  stopped: "the worker is stopping",
};
let paused = false;
let pause = new AbortController();
// What was asked of the source system is logged this often, when anything was
const usageLogSeconds = (() => {
  const value = Number(process.env.SOURCE_USAGE_LOG_SECONDS);
  return Number.isFinite(value) && value > 0 ? value : 300;
})();

boss.on("error", (error) => {
  console.error("[worker] pg-boss error:", error);
});

await boss.start();
await queue.createQueues(boss);
// The daily limits of the costly requests (signature details, registrations), counted in the database
source.limit(sourceLimit.take);
await checkPause();
const pauseTimer = setInterval(checkPause, PAUSE_CHECK_MS);
const usageTimer = setInterval(logUsage, usageLogSeconds * 1_000);

await reading.failInterrupted();
await pendency.failInterrupted();
await signature.failInterrupted();
await contractRefresh.failInterrupted();
await reviewQueue.failInterrupted();
await contractAction.failInterrupted();
await audit.failInterrupted();
await botReview.failInterrupted();
await botAttendance.failInterrupted();

// Each queue is asked for a new job this often (infra/queue.js)
const pollingIntervalSeconds = queue.pollingSeconds();

await boss.work(
  queue.names.readings,
  { pollingIntervalSeconds },
  async ([job]) => {
    await reading.collect(job.data.readingId, {
      signal: stopSignal(job),
      sweepAfter: job.data.sweepAfter === true,
    });
  },
);

await boss.work(
  queue.names.signatureSweeps,
  { pollingIntervalSeconds },
  async ([job]) => {
    const signal = stopSignal(job);
    // The nightly sweep is the one the audit comes after
    const nightly = job.data.auditAfter === true;
    const connection = await signature.run(job.data.sweepId, {
      signal,
      onTheirWay: job.data.onTheirWay === true,
      nightly,
    });

    if (signal.aborted) {
      return;
    }

    // At night the audit of the registrations comes last, with the sweep over. In the launch round, the
    // bot's opinion of the contracts on their way, with the chats and the signatures just read and the
    // registrations as the latest audit left them.
    if (nightly) {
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

await boss.work(
  queue.names.reviewQueueRefreshes,
  { pollingIntervalSeconds },
  async ([job]) => {
    await reviewQueue.run(job.data.refreshId, { signal: stopSignal(job) });
  },
);

// One change in the source system at a time (pg-boss hands one job at a time to each queue's worker)
await boss.work(
  queue.names.contractActions,
  { pollingIntervalSeconds },
  async ([job]) => {
    await contractAction.run(job.data.actionId, {
      signal: stopSignal(job),
    });
  },
);

await boss.work(
  queue.names.auditRuns,
  { pollingIntervalSeconds },
  async ([job]) => {
    const signal = stopSignal(job);
    // Only the worker reads the attached documents: the reader stays out of the app's pages
    await audit.run(job.data.runId, {
      signal,
      documents,
      vision,
      daytime: job.data.daytime === true,
      nightly: job.data.nightly === true,
    });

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
      signal: stopSignal(job),
      documents,
      vision,
    });
  },
);

// The ones left waiting when the worker stopped go on now
if (await botReview.hasQueued()) {
  await boss.send(queue.names.botReviews, {});
}

// The bot attending a contract by itself, a step at a time; the attachments are read here too
await boss.work(
  queue.names.botAttendances,
  { pollingIntervalSeconds },
  async ([job]) => {
    await botAttendance.work({
      signal: stopSignal(job),
      documents,
      vision,
    });
  },
);

// While contracts of the bot wait for the broker or for the signatures, it is woken at every beat, and
// the model says when it is time to read the source system's notification center (BOT_BELL_SECONDS); with
// nothing to wait for, nothing is asked. A step left with its go-ahead when the worker stopped goes on at the first beat.
await ringBell();
const bellTimer = setInterval(ringBell, botAttendance.beatMs());

// During the day, only where BOT_ATTENDANCE_CRON says when: the bot picks one contract awaiting review,
// and a person says whether it takes it
await boss.work(
  queue.names.botPicks,
  { pollingIntervalSeconds },
  async ([job]) => {
    if (paused) {
      console.log("[worker] bot's pick skipped: the worker is stopped");
      return;
    }

    try {
      const picked = await botAttendance.pick({ signal: stopSignal(job) });

      console.log(
        picked.attendance
          ? `[worker] the bot picked contract ${picked.sourceCode} and waits for the go-ahead`
          : `[worker] bot's pick skipped: ${PICK_SKIPS[picked.skipped]}`,
      );
    } catch (error) {
      console.error(`[worker] bot's pick failed: ${error.message}`);
    }
  },
);

const botPicks = await queue.scheduleBotPicks(boss);
console.log(
  botPicks ? `[worker] bot's picks at ${botPicks}` : "[worker] bot's picks off",
);

// Once a night: a reading, the chats of the contracts with a pendência and of the ones on their way, a
// signature sweep of the same contracts, then the audit of the registrations and the bot's opinions
await boss.work(
  queue.names.nightlyRefresh,
  { pollingIntervalSeconds },
  async () => {
    if (paused) {
      console.log("[worker] nightly reading skipped: the worker is stopped");
      return;
    }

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
    if (paused) {
      console.log("[worker] launch round skipped: the worker is stopped");
      return;
    }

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

// During business hours: the contracts awaiting review and in review of every city, read again
const QUEUE_ROUND_SKIPPED = {
  holiday: "it is a national holiday",
  busy: "a reading or a refresh is on its way",
  no_reading: "nothing was read yet",
  no_search: "the profile has no contractList.statusSearch",
};

await boss.work(
  queue.names.reviewQueueRound,
  { pollingIntervalSeconds },
  async ([job]) => {
    if (paused) {
      console.log("[worker] review queue round skipped: the worker is stopped");
      return;
    }

    try {
      const { refresh, skipped } = await reviewQueue.startRound(job.data?.day);

      console.log(
        refresh
          ? `[worker] review queue round: refresh ${refresh.id}`
          : `[worker] review queue round skipped: ${QUEUE_ROUND_SKIPPED[skipped]}`,
      );
    } catch (error) {
      console.error(`[worker] review queue round failed: ${error.message}`);
    }
  },
);

const queueRound = await queue.scheduleReviewQueueRound(boss);
console.log(
  queueRound
    ? `[worker] review queue round at ${queueRound}`
    : "[worker] review queue round off",
);

// During the day, only where DAYTIME_AUDIT_CRON says when: a few approved contracts audited each time
await boss.work(
  queue.names.daytimeAudit,
  { pollingIntervalSeconds },
  async () => {
    if (paused) {
      console.log("[worker] daytime audit skipped: the worker is stopped");
      return;
    }

    try {
      const { run, created } = await audit.requestDaytime();

      console.log(
        created
          ? `[worker] daytime audit: run ${run.id}`
          : "[worker] daytime audit skipped: an audit run is on its way",
      );
    } catch (error) {
      console.error(`[worker] daytime audit failed: ${error.message}`);
    }
  },
);

const daytimeAudit = await queue.scheduleDaytimeAudit(boss);
console.log(
  daytimeAudit
    ? `[worker] daytime audit at ${daytimeAudit}`
    : "[worker] daytime audit off",
);

console.log("[worker] started");

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => stop(signal));
}

// A job stops between two requests when the worker shuts down or when the panic button is pressed
function stopSignal(job) {
  return AbortSignal.any([job.signal, shutdown.signal, pause.signal]);
}

// Follows the panic button: pressed, the running jobs are stopped and the source client refuses every
// request; released, it all goes on with the next job. A database that does not answer keeps things as
// they were.
async function checkPause() {
  let now;

  try {
    now = await workerPause.isPaused();
  } catch {
    return;
  }

  if (now === paused) {
    return;
  }

  paused = now;
  source.halt(now);

  if (now) {
    pause.abort();
    console.log(
      "[worker] stopped from the status page: nothing more goes to the source system",
    );
  } else {
    pause = new AbortController();
    console.log("[worker] turned back on from the status page");

    // The contracts left waiting for the bot meanwhile go on
    try {
      if (await botReview.hasQueued()) {
        await boss.send(queue.names.botReviews, {});
      }
    } catch (error) {
      console.error(`[worker] the bot's queue did not wake: ${error.message}`);
    }
  }
}

async function ringBell() {
  if (paused) {
    return;
  }

  try {
    if (await botAttendance.hasWork()) {
      await boss.send(queue.names.botAttendances, {});
    }
  } catch (error) {
    console.error(`[worker] the bot's bell did not ring: ${error.message}`);
  }
}

// "[worker] source system, last 300 s: 75 requests (chat 46, signature_detail 22, list 4, ...)"
function logUsage() {
  const { requests, bytes, kinds } = source.takeUsage();

  if (requests === 0) {
    return;
  }

  const parts = Object.entries(kinds)
    .sort(([, first], [, second]) => second - first)
    .map(([kind, amount]) => `${kind} ${amount}`);
  const files =
    bytes > 0 ? ` · ${(bytes / 1_000_000).toFixed(1)} MB of files` : "";

  console.log(
    `[worker] source system, last ${usageLogSeconds} s: ${requests} requests (${parts.join(", ")})${files}`,
  );
}

async function stop(signal) {
  console.log(`[worker] ${signal} received, stopping`);
  clearInterval(pauseTimer);
  clearInterval(usageTimer);
  clearInterval(bellTimer);
  logUsage();
  shutdown.abort();
  await boss.stop({ graceful: true, timeout: 30_000 });
  console.log("[worker] stopped");
}
