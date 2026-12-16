import database from "#infra/database.js";

// The panic button of the status page. While a pause is open the worker sends nothing to the source
// system: what it was doing stops before its next request, and the rounds of the schedule are skipped.
// The worker looks at it every few seconds (worker/index.js); the queue keeps running, so turning it
// back on from the page is enough, from anywhere.
const CURRENT = `
  SELECT worker_pauses.paused_at, worker_pauses.resumed_at,
    paused.username AS paused_by, resumed.username AS resumed_by
  FROM worker_pauses
  LEFT JOIN users paused ON paused.id = worker_pauses.paused_by
  LEFT JOIN users resumed ON resumed.id = worker_pauses.resumed_by
  ORDER BY worker_pauses.paused_at DESC
  LIMIT 1;
`;

// Whether the worker is stopped now, and by whom and when it was stopped and turned on the last time
async function current() {
  const [row] = (await database.query(CURRENT)).rows;

  return {
    paused: row ? row.resumed_at === null : false,
    paused_at: row?.paused_at.toISOString() ?? null,
    paused_by: row?.paused_by ?? null,
    resumed_at: row?.resumed_at?.toISOString() ?? null,
    resumed_by: row?.resumed_by ?? null,
  };
}

// Stops the worker; a second press while it is stopped keeps the first one
async function pause(user) {
  await database.query({
    text: "INSERT INTO worker_pauses (paused_by) VALUES ($1) ON CONFLICT DO NOTHING;",
    values: [user.id],
  });

  return current();
}

// Turns it back on; nothing happens when it was not stopped
async function resume(user) {
  await database.query({
    text: "UPDATE worker_pauses SET resumed_at = now(), resumed_by = $1 WHERE resumed_at IS NULL;",
    values: [user.id],
  });

  return current();
}

// For the worker, every few seconds
async function isPaused() {
  const { rows } = await database.query(
    "SELECT EXISTS (SELECT 1 FROM worker_pauses WHERE resumed_at IS NULL) AS paused;",
  );

  return rows[0].paused;
}

const workerPause = {
  current,
  pause,
  resume,
  isPaused,
};

export default workerPause;
