import database from "#infra/database.js";
import {
  InternalServerError,
  NotFoundError,
  ServiceError,
  SourceError,
  ValidationError,
} from "#infra/errors.js";
import queue from "#infra/queue.js";
import source from "#infra/source.js";
import auditRules from "#models/audit-rules.js";
import audit from "#models/audit.js";
import authorization from "#models/authorization.js";
// Each imports the other, and neither uses the other before both are loaded
import botAttendance from "#models/bot-attendance.js";
import contract from "#models/contract.js";
import contractRefresh from "#models/contract-refresh.js";
import reviewRules from "#models/review-rules.js";
import review from "#models/review.js";
import status from "#models/status.js";
import visionCost from "#models/vision-cost.js";
import workerPause from "#models/worker-pause.js";

// The review bot's queue: contracts on their way that someone sent to the bot from its page, to be
// checked now. It is what reads the registration of a contract not approved yet: the nightly round only
// reads its chat and its signatures. The worker takes them one at a time: it reads the
// contract again (its line in the list, its chat and its signatures, whatever its status), audits the
// registration of its client (with the attachments, and the model with vision where the worker has
// one) and keeps the bot's opinion of it (models/review.js). Only reads the source system.
//
// The rows are the queue: a job only wakes the worker, which takes every contract waiting. A contract
// waits once: a second click while it waits finds the first one.
const OPEN_STATUSES = reviewRules.statuses;
// One click sends at most this many contracts, and the queue holds at most this many, so a day of
// clicks weighs on the source system like a short audit run
const MAX_PER_REQUEST = 50;
const MAX_QUEUED = 100;
// From a contract's menu of actions (reuse_recent), a contract the bot checked this long ago or less is
// not checked again: opening the menu twice reads the registration once
const RECHECK_MINUTES = 10;
// The page shows the contracts checked in the last days, the latest first
const RECENT_DAYS = 7;
const RECENT_LIMIT = 40;
// After this many contracts in a row that could not be checked, the source system is refusing them:
// the queue stops instead of going on asking it
const MAX_FAILURES_IN_A_ROW = 5;
const TIME_ZONE = "America/Sao_Paulo";

const INTERRUPTED = {
  name: "InterruptedError",
  message: "A conferência parou porque o worker foi desligado ou parado.",
  action: "Mande o contrato para o bot de novo.",
};

const LATEST_READING =
  "SELECT id FROM readings WHERE status = 'done' ORDER BY finished_at DESC LIMIT 1;";

// The next contract waiting, taken by the worker
const CLAIM = `
  UPDATE bot_reviews SET status = 'running', started_at = now()
  WHERE id = (
    SELECT id FROM bot_reviews WHERE status = 'queued'
    ORDER BY created_at, id
    LIMIT 1
    FOR UPDATE SKIP LOCKED
  )
  RETURNING id, contract_id;
`;

// With each contract goes what the team needs to find it (block and lot, broker and attendant), never
// the client; with each opinion, what the user said of it. $1 is the cities, or null for all of them,
// and $2 the user.
const COLUMNS = `
  bot_reviews.id, bot_reviews.status, bot_reviews.status_before, bot_reviews.status_after,
  bot_reviews.review_id, bot_reviews.verdict, bot_reviews.reasons, bot_reviews.error,
  bot_reviews.created_at, bot_reviews.started_at, bot_reviews.finished_at,
  contracts.source_code, contracts.city_name, contracts.development, contracts.identifier,
  contracts.broker, contracts.reviewer, contracts.status AS contract_status,
  review_feedback.agrees, review_feedback.note
`;
const FROM = `
  FROM bot_reviews
  JOIN contracts ON contracts.id = bot_reviews.contract_id
  LEFT JOIN review_feedback
    ON review_feedback.review_id = bot_reviews.review_id AND review_feedback.user_id = $2
  WHERE ($1::text[] IS NULL OR contracts.city_code = ANY($1::text[]))
`;

// Sends contracts to the bot: { source_codes: [1234, 1235] }, contracts on their way of the latest
// reading. A contract of a city the user does not see is not found, as if it were not there. With
// reuse_recent (the menu of actions), a contract the bot checked in the last RECHECK_MINUTES stays as it
// is. Gives how many went to the queue and how many were left out, waiting there already or just
// checked.
async function request(input, user) {
  const codes = codesOf(input?.source_codes);
  const reading = (await database.query(LATEST_READING)).rows[0];
  const { rows } = reading
    ? await database.query({
        text: `
          SELECT id, source_code, city_code, status FROM contracts
          WHERE last_reading_id = $1 AND source_code = ANY($2::bigint[]);
        `,
        values: [reading.id, codes],
      })
    : { rows: [] };
  const found = rows.filter(
    (row) =>
      authorization.canSeeCity(user, row.city_code) &&
      OPEN_STATUSES.includes(row.status),
  );
  const missing = codes.filter(
    (code) => !found.some((row) => Number(row.source_code) === code),
  );

  if (missing.length > 0) {
    throw new NotFoundError({
      message: `Contrato não encontrado entre os em andamento: ${missing.join(", ")}.`,
      action:
        "O bot confere os contratos em andamento da última leitura. Confira os códigos.",
    });
  }

  const recent =
    input?.reuse_recent === true
      ? await checkedLately(found.map(({ id }) => id))
      : new Set();
  const toQueue = found.filter(({ id }) => !recent.has(id));
  const waiting = (
    await database.query(
      "SELECT count(*)::int AS count FROM bot_reviews WHERE status IN ('queued', 'running');",
    )
  ).rows[0].count;

  if (waiting + toQueue.length > MAX_QUEUED) {
    throw new ValidationError({
      message: `A fila do bot tem ${waiting} contratos e cabem ${MAX_QUEUED}.`,
      action: "Espere a fila andar ou mande menos contratos.",
    });
  }

  const inserted = await database.query({
    text: `
      INSERT INTO bot_reviews (contract_id, user_id)
      SELECT unnest($1::uuid[]), $2
      ON CONFLICT DO NOTHING
      RETURNING id;
    `,
    values: [toQueue.map(({ id }) => id), user.id],
  });

  if (inserted.rowCount > 0) {
    try {
      await queue.send(queue.names.botReviews, {});
    } catch (error) {
      await database.query({
        text: "UPDATE bot_reviews SET status = 'failed', error = $2, finished_at = now() WHERE id = ANY($1::uuid[]);",
        values: [
          inserted.rows.map(({ id }) => id),
          JSON.stringify(publicError(error)),
        ],
      });
      throw error;
    }
  }

  return {
    queued: inserted.rowCount,
    already: found.length - inserted.rowCount,
  };
}

// The contracts the bot checked in the last RECHECK_MINUTES
async function checkedLately(contractIds) {
  const { rows } = await database.query({
    text: `
      SELECT DISTINCT contract_id FROM bot_reviews
      WHERE contract_id = ANY($1::uuid[]) AND status = 'done'
        AND finished_at >= now() - $2::int * interval '1 minute';
    `,
    values: [contractIds, RECHECK_MINUTES],
  });

  return new Set(rows.map((row) => row.contract_id));
}

// The latest time the bot was asked to check a contract, for its menu of actions: waiting, being
// checked, done or failed; null when it never was
async function latestOf(contractId) {
  const { rows } = await database.query({
    text: `
      SELECT id, status, error, created_at, finished_at FROM bot_reviews
      WHERE contract_id = $1
      ORDER BY created_at DESC, id
      LIMIT 1;
    `,
    values: [contractId],
  });

  if (rows.length === 0) {
    return null;
  }

  const [row] = rows;

  return {
    id: row.id,
    status: row.status,
    error: row.error,
    created_at: row.created_at.toISOString(),
    finished_at: row.finished_at?.toISOString() ?? null,
  };
}

// The codes of the contracts sent: whole numbers, each once
function codesOf(value) {
  const codes = Array.isArray(value) ? [...new Set(value.map(Number))] : [];

  if (
    codes.length === 0 ||
    codes.some((code) => !Number.isSafeInteger(code) || code <= 0)
  ) {
    throw new ValidationError({
      message: "Informe os códigos dos contratos em source_codes.",
      action: 'Envie, por exemplo, { "source_codes": [1234, 1235] }.',
    });
  }

  if (codes.length > MAX_PER_REQUEST) {
    throw new ValidationError({
      message: `Mande no máximo ${MAX_PER_REQUEST} contratos de cada vez para o bot.`,
      action: "Escolha menos contratos.",
    });
  }

  return codes;
}

// The contracts waiting or being checked, in the order they will be, then the ones checked in the last
// days, the latest first. One query for both: between two, a contract the bot finishes would be in
// neither.
async function listRecent(user) {
  const { rows } = await database.query({
    text: `
      SELECT * FROM (
        (
          SELECT ${COLUMNS} ${FROM}
            AND bot_reviews.status IN ('queued', 'running')
        )
        UNION ALL
        (
          SELECT ${COLUMNS} ${FROM}
            AND bot_reviews.status IN ('done', 'failed')
            AND bot_reviews.finished_at >= now() - $3::int * interval '1 day'
          ORDER BY bot_reviews.finished_at DESC, bot_reviews.id
          LIMIT $4
        )
      ) AS listed
      ORDER BY finished_at DESC NULLS FIRST, status = 'queued', created_at, id;
    `,
    values: [
      authorization.visibleCities(user),
      user.id,
      RECENT_DAYS,
      RECENT_LIMIT,
    ],
  });

  return rows.map(serialize);
}

// The numbers at the top of the bot's page: the queue, what the bot checked today (sent to it and in the
// audit runs) and the model with vision of this month, with its cost
async function summarize(user) {
  const cities = authorization.visibleCities(user);
  const [counts, audited, vision] = await Promise.all([
    database.query({
      text: `
        SELECT
          count(*) FILTER (WHERE bot_reviews.status = 'queued')::int AS queued,
          count(*) FILTER (WHERE bot_reviews.status = 'running')::int AS running,
          count(*) FILTER (
            WHERE bot_reviews.status = 'done' AND bot_reviews.finished_at >= ${startOf("day")}
          )::int AS done_today
        FROM bot_reviews
        JOIN contracts ON contracts.id = bot_reviews.contract_id
        WHERE ($1::text[] IS NULL OR contracts.city_code = ANY($1::text[]));
      `,
      values: [cities],
    }),
    database.query({
      text: `
        SELECT COALESCE(sum((city->>'audited_count')::int), 0)::int AS audited
        FROM audit_runs, jsonb_array_elements(COALESCE(audit_runs.cities, '[]'::jsonb)) AS city
        WHERE audit_runs.started_at >= ${startOf("day")}
          AND ($1::text[] IS NULL OR city->>'code' = ANY($1::text[]));
      `,
      values: [cities],
    }),
    database.query(`
      SELECT
        used.vision->>'model' AS model,
        sum((used.vision->>'asked')::int)::int AS asked,
        sum((used.vision->>'input_tokens')::bigint)::float8 AS input_tokens,
        sum((used.vision->>'output_tokens')::bigint)::float8 AS output_tokens,
        max(used.at) AS last_used_at
      FROM (
        SELECT vision, COALESCE(finished_at, started_at) AS at FROM audit_runs
        WHERE vision IS NOT NULL
        UNION ALL
        SELECT vision, finished_at FROM bot_reviews WHERE vision IS NOT NULL
      ) AS used
      WHERE used.at >= ${startOf("month")}
      GROUP BY 1
      ORDER BY max(used.at) DESC;
    `),
  ]);
  const [latest] = vision.rows;
  const costs = vision.rows.map((row) => visionCost.costOf(row));

  return {
    queued: counts.rows[0].queued,
    running: counts.rows[0].running,
    done_today: counts.rows[0].done_today,
    audited_today: audited.rows[0].audited,
    vision: {
      model: latest?.model ?? null,
      label: visionCost.labelOf(latest?.model ?? null),
      files_this_month: vision.rows.reduce((sum, row) => sum + row.asked, 0),
      // null when a model used this month has no price here
      cost_this_month: costs.includes(null)
        ? null
        : costs.reduce((sum, cost) => sum + cost, 0),
    },
  };
}

// What the bot's page shows above its three tabs (send contracts and follow the queue, the opinions of
// the contracts on their way, the audit of the approved ones), in the place chosen: the numbers of the
// bot, the worker and its nightly round, how many contracts on their way the bot says can be approved
// and how many approved today have findings in the registration. A tab that loads one of those lists
// itself hands over the promise of it (opinions, audits), so the list is read once.
async function overview({
  user,
  city = null,
  development = null,
  opinions = null,
  audits = null,
}) {
  const [summary, worker, paused, waiting, opinionList, auditList] =
    await Promise.all([
      summarize(user),
      status.getWorker(),
      workerPause.isPaused(),
      botAttendance.countWaiting(user),
      opinions ??
        review.listLatest({
          user,
          city,
          development,
          verdict: reviewRules.allVerdicts,
        }),
      audits ??
        audit.listLatest({
          user,
          city,
          development,
          scope: auditRules.defaultScope,
          verdict: auditRules.allVerdicts,
        }),
    ]);

  return {
    summary,
    nightly: worker.nightly,
    // Stopped by the panic button, the worker refuses what is sent, whether it is on or not
    worker_state: paused ? "paused" : worker.state,
    ready: opinionList.verdict_counts.approve,
    findings: auditList.today.findings,
    // Contracts the bot attends that wait for a person's go-ahead
    waiting,
  };
}

// The start of today or of this month, in Brasília's time, as SQL
function startOf(unit) {
  return `(date_trunc('${unit}', now() AT TIME ZONE '${TIME_ZONE}') AT TIME ZONE '${TIME_ZONE}')`;
}

// Run by the worker when a job wakes it: checks every contract waiting, one at a time, with one sign-in
// to the source system, one reader of the attachments and one model with vision for all of them.
// documents and vision are infra/documents.js and infra/vision.js, which only the worker loads.
async function drain({ signal, documents = null, vision = null } = {}) {
  let connection = null;
  let reader = null;
  let looker = null;
  let opened = false;
  const outcome = { done: 0, failed: 0 };
  let failuresInARow = 0;

  try {
    // The pause between two requests is the connector's (infra/source.js), whatever contract they are of
    while (!signal?.aborted) {
      const claimed = (await database.query(CLAIM)).rows[0];

      if (!claimed) {
        break;
      }

      // Without a sign-in nothing can be checked, and signing in again for each contract could lock
      // the robot's account: the contracts waiting end with the same reason
      if (!connection) {
        try {
          connection = await source.connect();
        } catch (error) {
          outcome.failed++;
          await recordFailure(claimed.id, error);
          await failWaiting(publicError(error));
          break;
        }
      }

      // Opened once for the queue: a model that is off or misconfigured says so once
      if (!opened) {
        reader = documents?.open() ?? null;
        looker = vision?.open() ?? null;
        opened = true;
      }

      try {
        const ended = await checkOne(claimed, {
          connection,
          reader,
          looker,
          signal,
        });
        outcome[ended]++;
        failuresInARow = ended === "failed" ? failuresInARow + 1 : 0;
      } catch (error) {
        outcome.failed++;
        failuresInARow++;

        if (signal?.aborted) {
          await saveFailure(claimed.id, INTERRUPTED);
          break;
        }

        await recordFailure(claimed.id, error);
      }

      if (failuresInARow >= MAX_FAILURES_IN_A_ROW) {
        await failWaiting({
          name: "SourceError",
          message: `O sistema de origem recusou ${MAX_FAILURES_IN_A_ROW} contratos seguidos, e a fila parou.`,
          action:
            "Mande os contratos para o bot de novo daqui a alguns minutos.",
        });
        break;
      }
    }
  } finally {
    await reader?.close();
  }

  if (outcome.done + outcome.failed > 0) {
    const looked = looker?.close();

    console.log(
      `[worker] bot reviews: ${outcome.done} contracts checked, ${outcome.failed} failed${
        looked
          ? `; document vision asked about ${looked.asked} files (${looked.input_tokens} tokens in, ${looked.output_tokens} out)`
          : ""
      }`,
    );
  }
}

// One contract of the queue: read again, audited and given the bot's opinion. Gives "done" or "failed".
async function checkOne(claimed, { connection, reader, looker, signal }) {
  const before = looker?.close() ?? null;
  const refreshed = await contractRefresh.readNow(
    claimed.contract_id,
    connection,
    { onTheirWay: true },
  );

  if (refreshed.status === "failed") {
    await saveFailure(claimed.id, refreshed.error);
    return "failed";
  }

  const audited = await audit.auditContract(claimed.contract_id, {
    connection,
    reader,
    looker,
    signal,
  });

  // The bot gives an opinion only of a contract still on its way: one approved meanwhile has none
  let opinion = null;

  if (OPEN_STATUSES.includes(refreshed.status_after)) {
    await review.record({ contractIds: [claimed.contract_id] });
    opinion = (
      await database.query({
        text: "SELECT id, verdict, reasons FROM contract_reviews WHERE contract_id = $1 ORDER BY created_at DESC LIMIT 1;",
        values: [claimed.contract_id],
      })
    ).rows[0];
  }

  // A registration the source system refused: the opinion goes on with the audit made before
  const note = audited?.error
    ? {
        name: "RegistrationRefused",
        message: `O sistema de origem recusou o cadastro (${audited.error}). O parecer usa a auditoria anterior.`,
      }
    : null;

  await database.query({
    text: `
      UPDATE bot_reviews SET
        status = 'done', status_before = $2, status_after = $3, review_id = $4, verdict = $5,
        reasons = $6, vision = $7, error = $8, finished_at = now()
      WHERE id = $1;
    `,
    values: [
      claimed.id,
      refreshed.status_before,
      refreshed.status_after,
      opinion?.id ?? null,
      opinion?.verdict ?? null,
      opinion ? JSON.stringify(opinion.reasons) : null,
      looker ? JSON.stringify(usedBetween(before, looker.close())) : null,
      note && JSON.stringify(note),
    ],
  });

  return "done";
}

// One contract checked right away, inside the worker, for the bot's own attendance of it
// (models/bot-attendance.js): the same reading, audit and opinion as a contract of the queue, kept as a
// row of it. Gives the row as it ended: { id, status, verdict, reasons, status_after, error }.
async function checkNow(
  contractId,
  { userId = null, connection, reader = null, looker = null, signal } = {},
) {
  const inserted = await database.query({
    text: `
      INSERT INTO bot_reviews (contract_id, user_id, status, started_at)
      VALUES ($1, $2, 'running', now())
      ON CONFLICT DO NOTHING
      RETURNING id, contract_id;
    `,
    values: [contractId, userId],
  });

  if (inserted.rowCount === 0) {
    throw new ServiceError({
      message: "O bot já está conferindo este contrato pela fila dele.",
      action: "Espere a fila terminar e peça para conferir de novo.",
    });
  }

  const claimed = inserted.rows[0];

  try {
    await checkOne(claimed, { connection, reader, looker, signal });
  } catch (error) {
    if (signal?.aborted) {
      await saveFailure(claimed.id, INTERRUPTED);
    } else {
      await recordFailure(claimed.id, error);
    }
  }

  const { rows } = await database.query({
    text: "SELECT id, status, verdict, reasons, status_after, error FROM bot_reviews WHERE id = $1;",
    values: [claimed.id],
  });

  return rows[0];
}

// What the model with vision was asked between two counts, or null when it was not asked at all
function usedBetween(before, after) {
  const used = {
    model: after.model,
    asked: after.asked - before.asked,
    kept: after.kept - before.kept,
    failed: after.failed - before.failed,
    input_tokens: after.input_tokens - before.input_tokens,
    output_tokens: after.output_tokens - before.output_tokens,
  };

  return used.asked + used.kept + used.failed > 0 ? used : null;
}

async function recordFailure(id, error) {
  const shown = publicError(error);

  console.error(
    `[worker] bot review ${id} failed: ${shown.message}`,
    shown.name === "InternalServerError" ? error : "",
  );

  await saveFailure(id, shown);
}

// Every contract still waiting ends with the reason the queue stopped
async function failWaiting(error) {
  await database.query({
    text: "UPDATE bot_reviews SET status = 'failed', error = $1, finished_at = now() WHERE status = 'queued';",
    values: [JSON.stringify(error)],
  });
}

async function saveFailure(id, error) {
  await database.query({
    text: "UPDATE bot_reviews SET status = 'failed', error = $2, finished_at = now() WHERE id = $1;",
    values: [id, JSON.stringify(error)],
  });
}

function publicError(error) {
  const shown =
    error instanceof SourceError || error instanceof ServiceError
      ? error
      : new InternalServerError({ cause: error });
  const { name, message, action } = shown.toJSON();

  return { name, message, action };
}

// A contract the worker was checking when it stopped would stay "running" forever; the ones still
// waiting go on when it starts again (hasQueued)
async function failInterrupted() {
  await database.query({
    text: "UPDATE bot_reviews SET status = 'failed', error = $1, finished_at = now() WHERE status = 'running';",
    values: [JSON.stringify(INTERRUPTED)],
  });
}

async function hasQueued() {
  const { rows } = await database.query(
    "SELECT EXISTS (SELECT 1 FROM bot_reviews WHERE status = 'queued') AS queued;",
  );
  return rows[0].queued;
}

function serialize(row) {
  return {
    id: row.id,
    status: row.status,
    source_code: Number(row.source_code),
    city: row.city_name,
    development: row.development,
    identifier: row.identifier,
    ...contract.unitOf(row.identifier),
    broker: row.broker,
    reviewer: row.reviewer,
    contract_status: row.contract_status,
    status_before: row.status_before,
    status_after: row.status_after,
    review_id: row.review_id,
    verdict: row.verdict,
    reasons: row.reasons,
    error: row.error,
    feedback:
      row.agrees === null ? null : { agrees: row.agrees, note: row.note },
    created_at: row.created_at.toISOString(),
    started_at: row.started_at?.toISOString() ?? null,
    finished_at: row.finished_at?.toISOString() ?? null,
  };
}

const botReview = {
  maxPerRequest: MAX_PER_REQUEST,
  request,
  latestOf,
  listRecent,
  summarize,
  overview,
  drain,
  checkNow,
  failInterrupted,
  hasQueued,
};

export default botReview;
