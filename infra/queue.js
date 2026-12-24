import { PgBoss } from "pg-boss";
import { ServiceError } from "#infra/errors.js";

// The worker's queues. The worker creates them when it starts, and the app creates them again before
// sending a job, which does nothing when they already exist.
const QUEUES = {
  // A reading makes its own passes and retries, so pg-boss never runs it a second time. After the list it
  // reads the chat of each contract with a pendência, one at a time: with the pause between two requests
  // (infra/source.js), the nightly one takes about an hour.
  readings: { retryLimit: 0, expireInSeconds: 10_800 },
  // A sweep reads the open requests one at a time, up to its share of the day's limit; it saves as it
  // goes, and a new sweep picks up where a stopped one left off
  "signature-sweeps": { retryLimit: 0, expireInSeconds: 10_800 },
  // One contract read again by the button on its row: a few calls, which wait for their turn among the
  // requests of the other jobs
  "contract-refreshes": { retryLimit: 0, expireInSeconds: 900 },
  // The contracts awaiting review and in review read again (models/review-queue.js): a few requests for
  // each city, or a pass over its list
  "review-queue-refreshes": { retryLimit: 0, expireInSeconds: 1_800 },
  // A change asked for on a contract's row (approve, send to be signed). An approval may wait up to
  // 10 minutes for the signatures. Never run twice: a write is not repeated.
  "contract-actions": { retryLimit: 0, expireInSeconds: 1_800 },
  // The audit reads the registration of one client at a time, up to its limit of contracts and its share
  // of the day's limit of requests; it saves as it goes, and a new run goes on with the contracts left
  "audit-runs": { retryLimit: 0, expireInSeconds: 14_400 },
  // The contracts sent to the review bot from its page (models/bot-review.js): a job wakes the worker,
  // which checks every contract waiting, at most 100, one at a time, a minute or two each
  "bot-reviews": { retryLimit: 0, expireInSeconds: 14_400 },
  // The bot attending a contract by itself (models/bot-attendance.js): a job wakes the worker, which goes
  // on with the open attendance until it waits for a person or for the signatures. One job waiting is
  // enough ("short"): the worker sends one at every beat of the bell while the bot waits.
  "bot-attendances": {
    retryLimit: 0,
    expireInSeconds: 3_600,
    policy: "short",
  },
  // At each time of the bot's day it picks a contract awaiting review: it may read a few of them again
  "bot-picks": { retryLimit: 0, expireInSeconds: 900 },
  // Once a night the worker asks for a reading, and a signature sweep after it
  "nightly-refresh": { retryLimit: 0, expireInSeconds: 300 },
  // At each time of the launch round the worker asks for a reading of the cities in their launch
  "launch-round": { retryLimit: 0, expireInSeconds: 300 },
  // At each time of the queue round the worker asks for a refresh of the review queue
  "review-queue-round": { retryLimit: 0, expireInSeconds: 300 },
  // At each time of the daytime audit the worker asks for a run of a few approved contracts
  "daytime-audit": { retryLimit: 0, expireInSeconds: 300 },
};

// How often the worker looks for a new job in each queue: every second, or every QUEUE_POLLING_SECONDS,
// which the tests make shorter. pg-boss takes no less than half a second.
const DEFAULT_POLLING_SECONDS = 1;
const MIN_POLLING_SECONDS = 0.5;

function pollingSeconds() {
  const value = Number(process.env.QUEUE_POLLING_SECONDS);

  return Number.isFinite(value) && value >= MIN_POLLING_SECONDS
    ? value
    : DEFAULT_POLLING_SECONDS;
}

// How long the worker's queue waits for the answer of a query: 30 seconds, or QUEUE_QUERY_TIMEOUT_SECONDS.
// After it the query fails and its connection is closed, for another one to open. When the machine's
// network changes (a VPN that reconnects), the connections open before it are never answered again nor
// closed: without this limit they take the whole pool, and the worker looks at no queue until the system
// gives them up, some 15 minutes later.
const DEFAULT_QUERY_TIMEOUT_SECONDS = 30;

function queryTimeoutSeconds() {
  const value = Number(process.env.QUEUE_QUERY_TIMEOUT_SECONDS);

  return Number.isFinite(value) && value > 0
    ? value
    : DEFAULT_QUERY_TIMEOUT_SECONDS;
}

// The nightly reading, in Brasília's time. NIGHTLY_REFRESH_CRON changes the time, and an empty value
// turns it off; during the day the readings are asked for on the screen.
const NIGHTLY_TIME_ZONE = "America/Sao_Paulo";
const DEFAULT_NIGHTLY_CRON = "0 3 * * *";

async function scheduleNightly(boss) {
  const cron = (
    process.env.NIGHTLY_REFRESH_CRON ?? DEFAULT_NIGHTLY_CRON
  ).trim();

  if (cron === "") {
    await boss.unschedule("nightly-refresh");
    return null;
  }

  await boss.schedule("nightly-refresh", cron, null, {
    tz: NIGHTLY_TIME_ZONE,
  });
  return `${cron} (${NIGHTLY_TIME_ZONE})`;
}

// The launch round (models/launch-round.js), in Brasília's time: every half hour from 7:00 to 21:30.
// LAUNCH_ROUND_CRON changes the times, and an empty value turns it off. Without a city in its launch
// (SOURCE_LAUNCH_DATES) each time does nothing.
const DEFAULT_LAUNCH_ROUND_CRON = "0,30 7-21 * * *";

async function scheduleLaunchRound(boss) {
  const cron = (
    process.env.LAUNCH_ROUND_CRON ?? DEFAULT_LAUNCH_ROUND_CRON
  ).trim();

  if (cron === "") {
    await boss.unschedule("launch-round");
    return null;
  }

  await boss.schedule("launch-round", cron, null, { tz: NIGHTLY_TIME_ZONE });
  return `${cron} (${NIGHTLY_TIME_ZONE})`;
}

// The queue round (models/review-queue.js), in Brasília's time: once an hour in business hours, from 8:15
// to 18:15, Monday to Friday, a quarter past so it does not start together with a launch round. The round
// itself skips the holidays. REVIEW_QUEUE_CRON changes the times, and an empty value turns it off.
const DEFAULT_REVIEW_QUEUE_CRON = "15 8-18 * * 1-5";

async function scheduleReviewQueueRound(boss) {
  const cron = (
    process.env.REVIEW_QUEUE_CRON ?? DEFAULT_REVIEW_QUEUE_CRON
  ).trim();

  if (cron === "") {
    await boss.unschedule("review-queue-round");
    return null;
  }

  await boss.schedule("review-queue-round", cron, null, {
    tz: NIGHTLY_TIME_ZONE,
  });
  return `${cron} (${NIGHTLY_TIME_ZONE})`;
}

// The daytime audit (models/audit.js), in Brasília's time: a few approved contracts at each time. It adds
// to what the source system gets in business hours, so it only runs where DAYTIME_AUDIT_CRON says when.
// "" where it is off: the nightly audit reads the approved contracts too then.
function daytimeAuditCron() {
  return (process.env.DAYTIME_AUDIT_CRON ?? "").trim();
}

async function scheduleDaytimeAudit(boss) {
  const cron = daytimeAuditCron();

  if (cron === "") {
    await boss.unschedule("daytime-audit");
    return null;
  }

  await boss.schedule("daytime-audit", cron, null, { tz: NIGHTLY_TIME_ZONE });
  return `${cron} (${NIGHTLY_TIME_ZONE})`;
}

// The times at which the review bot picks a contract by itself (models/bot-attendance.js), in Brasília's
// time: one contract at each. It only runs where BOT_ATTENDANCE_CRON says when.
async function scheduleBotPicks(boss) {
  const cron = (process.env.BOT_ATTENDANCE_CRON ?? "").trim();

  if (cron === "") {
    await boss.unschedule("bot-picks");
    return null;
  }

  await boss.schedule("bot-picks", cron, null, { tz: NIGHTLY_TIME_ZONE });
  return `${cron} (${NIGHTLY_TIME_ZONE})`;
}

// Creating a queue that exists changes nothing, so the options are applied again to reach it. The
// policy is set when the queue is made and cannot change.
async function createQueues(boss) {
  for (const [name, options] of Object.entries(QUEUES)) {
    await boss.createQueue(name, options);
    await boss.updateQueue(
      name,
      Object.fromEntries(
        Object.entries(options).filter(([key]) => key !== "policy"),
      ),
    );
  }
}

// The app sends a job only when someone asks for one, so each call opens and closes its own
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
  names: {
    readings: "readings",
    signatureSweeps: "signature-sweeps",
    contractRefreshes: "contract-refreshes",
    reviewQueueRefreshes: "review-queue-refreshes",
    contractActions: "contract-actions",
    auditRuns: "audit-runs",
    botReviews: "bot-reviews",
    botAttendances: "bot-attendances",
    botPicks: "bot-picks",
    nightlyRefresh: "nightly-refresh",
    launchRound: "launch-round",
    reviewQueueRound: "review-queue-round",
    daytimeAudit: "daytime-audit",
  },
  createQueues,
  pollingSeconds,
  queryTimeoutSeconds,
  scheduleNightly,
  scheduleLaunchRound,
  scheduleReviewQueueRound,
  daytimeAuditCron,
  scheduleDaytimeAudit,
  scheduleBotPicks,
  send,
};

export default queue;
