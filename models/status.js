import database from "#infra/database.js";

async function getStatus() {
  const result = await database.query(`
    SELECT
      current_setting('server_version') AS version,
      current_setting('max_connections')::int AS max_connections,
      (
        SELECT count(*)::int
        FROM pg_stat_activity
        WHERE datname = current_database()
      ) AS opened_connections;
  `);
  const [databaseStatus] = result.rows;

  return {
    updated_at: new Date().toISOString(),
    dependencies: {
      database: {
        version: databaseStatus.version,
        max_connections: databaseStatus.max_connections,
        opened_connections: databaseStatus.opened_connections,
      },
    },
  };
}

// pg-boss keeps a row for each instance it started, refreshed every 30 seconds, and reads one as quiet
// after three missed beats. Only the worker registers there: the app sends its jobs with registerInstance
// off. The nightly reading, the launch round and the queue round are the worker's schedules, kept by
// pg-boss too.
const QUIET_BEATS = 3;
const NIGHTLY_QUEUE = "nightly-refresh";
const LAUNCH_ROUND_QUEUE = "launch-round";
const REVIEW_QUEUE_ROUND_QUEUE = "review-queue-round";

// The worker as the queue sees it: "live", "quiet" (it stopped answering: it crashed, or its machine
// went off or offline), "stopped" (it was shut down) or "never" (it never started on this database)
async function getWorker() {
  const queueResult = await database.query(
    "SELECT to_regclass('pgboss.instance') IS NOT NULL AND to_regclass('pgboss.schedule') IS NOT NULL AS exists;",
  );

  if (!queueResult.rows[0].exists) {
    return {
      state: "never",
      nightly: null,
      launch_round: null,
      queue_round: null,
    };
  }

  const instanceResult = await database.query({
    text: `
      SELECT
        started_on, heartbeat_on, stopped_on,
        stopped_on IS NULL
          AND heartbeat_on >= now() - heartbeat_seconds * $1::int * interval '1 second' AS live
      FROM pgboss.instance
      ORDER BY started_on DESC
      LIMIT 1;
    `,
    values: [QUIET_BEATS],
  });
  const scheduleResult = await database.query({
    text: "SELECT name, cron, timezone FROM pgboss.schedule WHERE name = ANY($1::text[]);",
    values: [[NIGHTLY_QUEUE, LAUNCH_ROUND_QUEUE, REVIEW_QUEUE_ROUND_QUEUE]],
  });
  const [instance] = instanceResult.rows;
  const scheduleOf = (name) => {
    const schedule = scheduleResult.rows.find((row) => row.name === name);
    return schedule
      ? { cron: schedule.cron, time_zone: schedule.timezone }
      : null;
  };
  const schedules = {
    nightly: scheduleOf(NIGHTLY_QUEUE),
    launch_round: scheduleOf(LAUNCH_ROUND_QUEUE),
    queue_round: scheduleOf(REVIEW_QUEUE_ROUND_QUEUE),
  };

  if (!instance) {
    return { state: "never", ...schedules };
  }

  return {
    state: stateOf(instance),
    started_at: instance.started_on.toISOString(),
    heartbeat_at: instance.heartbeat_on.toISOString(),
    stopped_at: instance.stopped_on?.toISOString() ?? null,
    ...schedules,
  };
}

function stateOf(instance) {
  if (instance.stopped_on) {
    return "stopped";
  }

  return instance.live ? "live" : "quiet";
}

const status = {
  getStatus,
  getWorker,
};

export default status;
