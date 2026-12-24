import { setTimeout as sleep } from "node:timers/promises";
import database from "#infra/database.js";
import {
  InternalServerError,
  NotFoundError,
  ServiceError,
  SourceError,
  SourceLimitError,
  ValidationError,
} from "#infra/errors.js";
import queue from "#infra/queue.js";
import source from "#infra/source.js";
import auditRules from "#models/audit-rules.js";
import authorization from "#models/authorization.js";
import cityCounters from "#models/city-counters.js";
import contract from "#models/contract.js";
import pendencyKind from "#models/pendency-kind.js";
import pendencySubject from "#models/pendency-subject.js";
import pendency from "#models/pendency.js";
import readingPosition from "#models/reading-position.js";
import sourceLimit from "#models/source-limit.js";
import stillness from "#models/stillness.js";

// The audit reads the registration of the client of each contract in the external system and says what
// is missing in it: a required field in blank, the second address, the reference contacts, a document
// not attached (models/audit-rules.js). It only reads, and keeps no value of the registration: what is
// saved of each contract is the verdict, the findings and a few counts.
//
// An approved contract with nothing to fix in the registration is not read again. The ones still on
// their way are read again at every run someone asks for: the broker is still fixing them. The nightly
// run reads again only the ones the broker did something about, and once in a while the rest that has
// something to fix.
const SCOPES = auditRules.scopes;
const DEFAULT_SCOPE = auditRules.defaultScope;
const DEFAULT_VERDICT = auditRules.defaultVerdict;
const ALL_VERDICTS = auditRules.allVerdicts;
const AUDITED_STATUSES = SCOPES.flatMap((scope) => scope.statuses);
const SETTLED_STATUSES = new Set(
  SCOPES.find((scope) => scope.id === DEFAULT_SCOPE).statuses,
);
const OPEN_SCOPE = "open";
// A contract that leaves one of these was with the broker, who had something to fix
const BROKER_STATUSES = ["pending", "reviewed_awaiting_broker"];
// A run reads this many registrations and leaves the rest for the next one, so no run weighs on the
// external system for hours: AUDIT_RUN_LIMIT changes it
const DEFAULT_RUN_LIMIT = 500;
// The daytime audit reads this many at each of its times: DAYTIME_AUDIT_CONTRACTS changes it
const DEFAULT_DAYTIME_LIMIT = 10;
const MAX_BACKOFF_MS = 30_000;
const MAX_FAILURES_IN_A_ROW = 8;
const RECENT_LIMIT = 20;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PUBLIC_COLUMNS = `
  id, status, scope, reading_id, reading_finished_at, target_count, waiting_count, audited_count,
  failed_count, cities, error, created_at, started_at, finished_at
`;

const LATEST_READING =
  "SELECT id, finished_at, cities FROM readings WHERE status = 'done' ORDER BY finished_at DESC LIMIT 1;";

const CANDIDATES = `
  SELECT
    contracts.id, contracts.source_code, contracts.city_code, contracts.client_name,
    contracts.seller, contracts.status,
    contract_audits.verdict, contract_audits.rules, contract_audits.error,
    contract_audits.audited_at, contract_audits.checked_at,
    contract_pendencies.items AS pendency_items, contract_pendencies.last_message,
    contracts.sent_at, ${stillness.movedAt()} AS moved_at,
    ${stillness.movedAt({ from: "$3::text[]" })} AS left_broker_at,
    coalesce((contract_audits.facts->>'company')::boolean, false) AS company
  FROM contracts
  LEFT JOIN contract_audits ON contract_audits.contract_id = contracts.id
  LEFT JOIN contract_pendencies ON contract_pendencies.contract_id = contracts.id
  WHERE contracts.last_reading_id = $1 AND contracts.status = ANY($2::text[]);
`;

// The run's cities with the contracts each one left for the next run ($3, { code: count }) moved from
// its targets to its waiting ones
const LEFT_BY_CITY = `COALESCE(
  (
    SELECT jsonb_agg(
      CASE WHEN $3::jsonb ? (city->>'code') THEN
        jsonb_set(
          jsonb_set(
            city,
            '{target_count}',
            to_jsonb((city->>'target_count')::integer - ($3::jsonb->>(city->>'code'))::integer)
          ),
          '{waiting_count}',
          to_jsonb((city->>'waiting_count')::integer + ($3::jsonb->>(city->>'code'))::integer)
        )
      ELSE city END
      ORDER BY position
    )
    FROM jsonb_array_elements(cities) WITH ORDINALITY AS element(city, position)
  ),
  cities
)`;

// $1 is the run
const SAVE_AUDIT = `
  INSERT INTO contract_audits (
    contract_id, verdict, findings, facts, contract_status, rules, audited_at, error, checked_at,
    run_id
  )
  VALUES ($2, $3, $4, $5, $6, $7, now(), NULL, now(), $1::uuid)
  ON CONFLICT (contract_id) DO UPDATE SET
    verdict = EXCLUDED.verdict,
    findings = EXCLUDED.findings,
    facts = EXCLUDED.facts,
    contract_status = EXCLUDED.contract_status,
    rules = EXCLUDED.rules,
    audited_at = EXCLUDED.audited_at,
    error = NULL,
    checked_at = EXCLUDED.checked_at,
    run_id = EXCLUDED.run_id
`;

// A refused registration keeps the verdict it had before, with the reason next to it
const SAVE_REFUSAL = `
  INSERT INTO contract_audits (contract_id, error, checked_at, run_id)
  VALUES ($2, $3, now(), $1::uuid)
  ON CONFLICT (contract_id) DO UPDATE SET
    error = EXCLUDED.error,
    checked_at = EXCLUDED.checked_at,
    run_id = EXCLUDED.run_id
`;

const LATEST_AUDITS = `
  SELECT
    contracts.source_code, contracts.city_name, contracts.development, contracts.identifier,
    contracts.broker, contracts.reviewer, contracts.status, contracts.sent_at,
    contract_audits.verdict, contract_audits.findings, contract_audits.facts,
    contract_audits.audited_at, contract_audits.error, contract_audits.checked_at,
    contract_pendencies.items AS pendency_items
  FROM contracts
  LEFT JOIN contract_audits ON contract_audits.contract_id = contracts.id
  LEFT JOIN contract_pendencies ON contract_pendencies.contract_id = contracts.id
  WHERE contracts.last_reading_id = $1 AND contracts.status = ANY($2::text[])
    AND ($3::text[] IS NULL OR contracts.city_code = ANY($3::text[]));
`;

const collator = new Intl.Collator("pt-BR", {
  sensitivity: "base",
  numeric: true,
});

// Creates a run and hands it to the worker, or returns the one already queued or running. With a
// scope the run audits only that group of contracts; without one, all of them. A daytime run reads only a
// few of them (requestDaytime).
async function request({
  scope = null,
  daytime = false,
  nightly = false,
} = {}) {
  if (scope !== null && !SCOPES.some((candidate) => candidate.id === scope)) {
    throw new ValidationError({
      message: `Grupo desconhecido: use ${listIds(SCOPES)}.`,
    });
  }

  if (!(await findLatestReading())) {
    throw noReading();
  }

  // Between the insert and the select the active run can finish, so it tries again
  for (let attempt = 1; attempt <= 3; attempt++) {
    const inserted = await database.query({
      text: `INSERT INTO audit_runs (scope) VALUES ($1) ON CONFLICT DO NOTHING RETURNING ${PUBLIC_COLUMNS};`,
      values: [scope],
    });

    if (inserted.rowCount === 1) {
      const [run] = inserted.rows;

      try {
        await queue.send(queue.names.auditRuns, {
          runId: run.id,
          ...(daytime ? { daytime } : {}),
          ...(nightly ? { nightly } : {}),
        });
      } catch (error) {
        await recordFailure(run.id, error);
        throw error;
      }

      return { run: serialize(run), created: true };
    }

    const active = await database.query(
      `SELECT ${PUBLIC_COLUMNS} FROM audit_runs WHERE status IN ('queued', 'running') LIMIT 1;`,
    );

    if (active.rowCount === 1) {
      return { run: serialize(active.rows[0]), created: false };
    }
  }

  throw new ServiceError({
    message: "Não deu para pôr a auditoria dos cadastros na fila.",
  });
}

// After the nightly signature sweep, when the profile reads the registrations. The approved contracts
// are left to the daytime audit where there is one. A run that cannot be queued does not fail the
// sweep's job.
async function requestAfterSweep(connection) {
  if (!connection?.readsRegistration) {
    return;
  }

  try {
    await request({
      nightly: true,
      scope: queue.daytimeAuditCron() ? OPEN_SCOPE : null,
    });
  } catch (error) {
    console.error(
      `[worker] the audit after the nightly sweep was not queued: ${error.message}`,
    );
  }
}

// At each time of the daytime audit (DAYTIME_AUDIT_CRON, in infra/queue.js): a run of a few approved
// contracts, which the nightly run leaves to it, with a limit of their own. With a run already on its
// way, this time is skipped.
async function requestDaytime() {
  return request({ scope: DEFAULT_SCOPE, daytime: true });
}

async function findRecent() {
  const result = await database.query(
    `SELECT ${PUBLIC_COLUMNS} FROM audit_runs ORDER BY created_at DESC LIMIT ${RECENT_LIMIT};`,
  );

  return result.rows.map(serialize);
}

async function findById(id) {
  const notFound = new NotFoundError({
    message: "Auditoria não encontrada.",
    action: "Verifique se o id da auditoria está certo.",
  });

  if (!UUID.test(String(id))) {
    throw notFound;
  }

  const result = await database.query({
    text: `SELECT ${PUBLIC_COLUMNS} FROM audit_runs WHERE id = $1;`,
    values: [id],
  });

  if (result.rowCount === 0) {
    throw notFound;
  }

  return serialize(result.rows[0]);
}

// The latest run, whatever its status, and the latest one that finished well and looked at the contracts
// of the group
async function findLatest(scope) {
  const [latest, latestDone] = await Promise.all([
    database.query(
      `SELECT ${PUBLIC_COLUMNS} FROM audit_runs ORDER BY created_at DESC LIMIT 1;`,
    ),
    database.query({
      text: `
        SELECT ${PUBLIC_COLUMNS} FROM audit_runs
        WHERE status = 'done' AND (scope IS NULL OR scope = $1)
        ORDER BY finished_at DESC
        LIMIT 1;
      `,
      values: [scope],
    }),
  ]);
  const first = (result) => (result.rows[0] ? serialize(result.rows[0]) : null);

  return { latest: first(latest), latestDone: first(latestDone) };
}

// Run by the worker for each run in the queue. The signal stops it between two contracts when the
// worker shuts down; whatever it saved until then stays.
async function run(
  runId,
  {
    signal,
    documents = null,
    vision = null,
    daytime = false,
    nightly = false,
  } = {},
) {
  const started = await database.query({
    text: "UPDATE audit_runs SET status = 'running', started_at = now() WHERE id = $1 AND status = 'queued' RETURNING scope;",
    values: [runId],
  });

  if (started.rowCount === 0) {
    return;
  }

  const scope = SCOPES.find(({ id }) => id === started.rows[0].scope);

  try {
    const reading = await findLatestReading();

    if (!reading) {
      throw noReading();
    }

    const registrationKind = daytime ? "daytime_registration" : "registration";
    const connection = await source.connect({ registrationKind });

    if (!connection.readsRegistration) {
      throw new SourceError({
        message:
          "O perfil do sistema de origem não tem as consultas do cadastro do cliente.",
        action:
          "Acrescente registration ao perfil apontado por SOURCE_PROFILE.",
      });
    }

    const rules = `${auditRules.version}.${connection.registrationVersion}`;
    const candidates = (
      await database.query({
        text: CANDIDATES,
        values: [
          reading.id,
          scope?.statuses ?? AUDITED_STATUSES,
          BROKER_STATUSES,
        ],
      })
    ).rows;
    const plan = planRun(candidates, {
      rules,
      nightly,
      limit: daytime ? readDaytimeLimit() : readLimit(),
    });

    await database.query({
      text: `
        UPDATE audit_runs
        SET reading_id = $2, reading_finished_at = $3, target_count = $4, waiting_count = $5,
          cities = $6
        WHERE id = $1;
      `,
      values: [
        runId,
        reading.id,
        reading.finished_at,
        plan.targets.length,
        plan.waiting,
        JSON.stringify(plan.cities),
      ],
    });

    console.log(
      `[worker] audit run ${runId}: ${plan.targets.length} registrations to read, ${plan.waiting} left for the next run`,
    );

    // The reader of the attached documents, which only the worker has, opened for this run alone
    const reader = documents?.open() ?? null;
    // And the model that looks at what the reader could not tell, only where the worker is told to
    // use one
    const looker = vision?.open() ?? null;
    let outcome;

    try {
      outcome = await auditTargets({
        runId,
        connection,
        targets: plan.targets,
        rules,
        signal,
        reader,
        looker,
        registrationKind,
      });
    } finally {
      await reader?.close();

      if (looker) {
        const looked = looker.close();

        console.log(
          `[worker] audit run ${runId}: document vision asked about ${looked.asked} files (${looked.input_tokens} tokens in, ${looked.output_tokens} out), ${looked.kept} answered from the record, ${looked.failed} not answered`,
        );
        await keepVision(runId, looked);
      }
    }

    // The contracts a run left at its share of the day's limit go to the next run, like the ones past
    // its limit of contracts
    await database.query({
      text: `
        UPDATE audit_runs
        SET status = 'done', finished_at = now(), target_count = target_count - $2,
          waiting_count = waiting_count + $2, cities = ${LEFT_BY_CITY}
        WHERE id = $1;
      `,
      values: [
        runId,
        outcome.left.length,
        JSON.stringify(countByCity(outcome.left)),
      ],
    });

    console.log(
      `[worker] audit run ${runId}: done, ${outcome.audited} registrations read, ${outcome.failed} refused${
        outcome.left.length > 0
          ? `, ${outcome.left.length} left for the next run (daily limit)`
          : ""
      }`,
    );
  } catch (error) {
    if (signal?.aborted) {
      await saveFailure(runId, INTERRUPTED);
      return;
    }

    await recordFailure(runId, error);
  }
}

// The contracts a run left, city by city, for LEFT_BY_CITY
function countByCity(targets) {
  const counts = {};

  for (const target of targets) {
    counts[target.city_code] = (counts[target.city_code] ?? 0) + 1;
  }

  return counts;
}

function onItsWay({ status }) {
  return !SETTLED_STATUSES.has(status);
}

// Whether the broker did something since the registration was last read: the contract is no longer with
// them, or the last word in the chat is theirs
function brokerActed({ audited_at, left_broker_at, last_message }) {
  return (
    audited_at !== null &&
    (left_broker_at > audited_at ||
      (last_message?.from === "broker" &&
        new Date(last_message.at) > audited_at))
  );
}

// Whether a run reads the registration of the contract. One never read, or read by other rules, always,
// and so does one the broker did something about since. A complete registration stays as it is once the
// contract is approved; one with something to fix is read again, in case it was fixed, and so are the
// contracts on their way. The nightly run leaves these alone while the registration is complete and
// nobody asks for anything in the chat; the others seldom change without the broker showing up, and each
// one takes several requests, so it looks at them again after as many weeks as the nights a chat waits
// (models/stillness.js). A company's registration is never settled: its rules are not in the version
// (infra/source.js), and companies are few.
function isDue(candidate, { rules, nightly, at }) {
  if (
    candidate.verdict === null ||
    candidate.rules !== rules ||
    brokerActed(candidate)
  ) {
    return true;
  }

  const complete = candidate.verdict === "clear" && !candidate.company;

  if (!onItsWay(candidate)) {
    return !complete;
  }

  if (!nightly || candidate.error !== null) {
    return true;
  }

  if (complete && pendencyKind.lastAskedAt(candidate.pendency_items) === null) {
    return false;
  }

  const { sent_at, moved_at, last_message } = candidate;
  const since = stillness.latest(
    sent_at,
    moved_at,
    last_message && new Date(last_message.at),
  );

  return stillness.isDue({
    sourceCode: candidate.source_code,
    seenAt: candidate.checked_at,
    nights: stillness.nightsApart(since, at) * stillness.longest(),
    at,
  });
}

// Which contracts this run reads (isDue), up to its limit. The contracts on their way come first, the
// never audited ahead and then the ones the broker did something about: they are the ones that change
// from one day to the next, and the opinion of the review bot is made of what the audit saw in them.
// Then the approved ones never audited, and the approved ones with something to look at again. In each
// group, the ones looked at longest ago, and of those the newest contract, which is the one the team can
// still fix; past the limit they wait for the next run.
function planRun(candidates, { rules, limit, nightly = false }) {
  const at = new Date();
  const turn = (candidate) => {
    const again = candidate.verdict !== null;

    return onItsWay(candidate)
      ? Number(again) + Number(again && !brokerActed(candidate))
      : 3 + Number(again);
  };
  const due = candidates
    .filter((candidate) => isDue(candidate, { rules, nightly, at }))
    .sort(
      (first, second) =>
        turn(first) - turn(second) ||
        (first.checked_at?.getTime() ?? 0) -
          (second.checked_at?.getTime() ?? 0) ||
        Number(second.source_code) - Number(first.source_code),
    );
  const targets = due.slice(0, limit);
  const cities = new Map();

  for (const [index, candidate] of due.entries()) {
    const city = cities.get(candidate.city_code) ?? {
      code: candidate.city_code,
      target_count: 0,
      waiting_count: 0,
      audited_count: 0,
      failed_count: 0,
    };

    cities.set(candidate.city_code, city);

    if (index < limit) {
      city.target_count++;
    } else {
      city.waiting_count++;
    }
  }

  return {
    targets,
    waiting: due.length - targets.length,
    cities: [...cities.values()].sort((first, second) =>
      first.code.localeCompare(second.code, "en", { numeric: true }),
    ),
  };
}

// Reads the registrations one at a time and saves each contract as soon as its answer arrives. A run
// takes only its share of the day's limit of registration requests (models/source-limit.js): the
// contracts left wait for the next run.
async function auditTargets({
  runId,
  connection,
  targets,
  rules,
  signal,
  reader,
  looker = null,
  registrationKind = "registration",
}) {
  const outcome = { audited: 0, failed: 0, left: [] };
  let failuresInARow = 0;

  for (const [index, target] of targets.entries()) {
    signal?.throwIfAborted();

    // On top of the pause between two requests (infra/source.js), after a refusal, longer with each
    // refusal in a row
    if (failuresInARow > 0) {
      await sleep(
        Math.min(connection.pauseMs * 4 * failuresInARow, MAX_BACKOFF_MS),
        undefined,
        { signal },
      );
    }

    if (!(await sourceLimit.allowsRound(registrationKind))) {
      outcome.left = targets.slice(index);
      break;
    }

    let registration;

    try {
      registration = await readRegistrationOf(target, {
        connection,
        reader,
        looker,
        signal,
      });
    } catch (error) {
      // The limit came in the middle of this contract: it is read again in the next run
      if (error instanceof SourceLimitError) {
        outcome.left = targets.slice(index);
        break;
      }

      if (!(error instanceof SourceError || error instanceof ServiceError)) {
        throw error;
      }

      failuresInARow++;
      outcome.failed++;
      await database.query({
        text: `
          WITH saved AS (${SAVE_REFUSAL})
          UPDATE audit_runs
          SET failed_count = failed_count + 1, cities = ${cityCounters.raise(cityCounters.cityOfContract("$2"), { failed_count: 1 })}
          WHERE id = $1;
        `,
        values: [runId, target.id, error.message],
      });

      if (failuresInARow >= MAX_FAILURES_IN_A_ROW) {
        throw new SourceError({
          message: `O sistema de origem recusou ${MAX_FAILURES_IN_A_ROW} consultas de cadastro seguidas.`,
          action:
            "O que já foi auditado ficou salvo. Tente de novo em alguns minutos.",
        });
      }

      continue;
    }

    failuresInARow = 0;
    outcome.audited++;
    const { verdict, findings, facts } = auditRules.evaluate(registration);

    await database.query({
      text: `
        WITH saved AS (${SAVE_AUDIT})
        UPDATE audit_runs
        SET audited_count = audited_count + 1, cities = ${cityCounters.raise(cityCounters.cityOfContract("$2"), { audited_count: 1 })}
        WHERE id = $1;
      `,
      values: [
        runId,
        target.id,
        verdict,
        JSON.stringify(findings),
        JSON.stringify(facts),
        target.status,
        rules,
      ],
    });
  }

  return outcome;
}

// The registration of the client of one contract, through the connector
function readRegistrationOf(target, { connection, reader, looker, signal }) {
  return connection.readRegistration({
    clientName: target.client_name,
    seller: target.seller,
    reader,
    vision: looker,
    // Where the chat is read and a reviewer asked for something: was a file sent since?
    since: pendency.statusesOf({ onTheirWay: true }).includes(target.status)
      ? pendencyKind.lastAskedAt(target.pendency_items)
      : null,
    signal,
  });
}

// One contract audited on its own, outside a run: the review bot's queue (models/bot-review.js) reads
// the contracts someone sent it. The same reading and the same verdict as in a run. A refused
// registration keeps the verdict it had, with the reason next to it, and the bot goes on with it.
// Gives the verdict, the error of a refusal, or null for a contract the audit does not cover.
async function auditContract(
  contractId,
  { connection, reader = null, looker = null, signal } = {},
) {
  if (!connection.readsRegistration) {
    return null;
  }

  const { rows } = await database.query({
    text: `
      SELECT
        contracts.id, contracts.source_code, contracts.client_name, contracts.seller,
        contracts.status, contract_pendencies.items AS pendency_items
      FROM contracts
      LEFT JOIN contract_pendencies ON contract_pendencies.contract_id = contracts.id
      WHERE contracts.id = $1;
    `,
    values: [contractId],
  });
  const [target] = rows;

  if (!target || !AUDITED_STATUSES.includes(target.status)) {
    return null;
  }

  let registration;

  try {
    registration = await readRegistrationOf(target, {
      connection,
      reader,
      looker,
      signal,
    });
  } catch (error) {
    if (!(error instanceof SourceError || error instanceof ServiceError)) {
      throw error;
    }

    await database.query({
      text: `${SAVE_REFUSAL};`,
      values: [null, target.id, error.message],
    });
    return { error: error.message };
  }

  const { verdict, findings, facts } = auditRules.evaluate(registration);

  await database.query({
    text: `${SAVE_AUDIT};`,
    values: [
      null,
      target.id,
      verdict,
      JSON.stringify(findings),
      JSON.stringify(facts),
      target.status,
      `${auditRules.version}.${connection.registrationVersion}`,
    ],
  });

  return { verdict };
}

// What the model with vision was asked in a run, kept next to it for the cost of the bot. A failure
// here does not fail the run.
async function keepVision(runId, looked) {
  try {
    await database.query({
      text: "UPDATE audit_runs SET vision = $2 WHERE id = $1;",
      values: [runId, JSON.stringify(looked)],
    });
  } catch (error) {
    console.error(
      `[worker] audit run ${runId}: the use of the model with vision was not kept: ${error.message}`,
    );
  }
}

// The contracts of the latest reading with what the audit found, of one city and development or of all
// the cities the user sees: the approved ones or the ones on their way, with one verdict or all. With
// each contract goes what the team needs to find it (block and lot, broker and attendant), never the
// client. The counts by finding and by attendant are of the whole scope, whatever the verdict chosen.
async function listLatest({
  user,
  city = null,
  development = null,
  scope = DEFAULT_SCOPE,
  verdict = DEFAULT_VERDICT,
} = {}) {
  const selectedScope = SCOPES.find((candidate) => candidate.id === scope);

  if (!selectedScope) {
    throw new ValidationError({
      message: `Grupo desconhecido: use ${listIds(SCOPES)}.`,
    });
  }

  if (
    verdict !== ALL_VERDICTS &&
    !auditRules.verdicts.some((candidate) => candidate.id === verdict)
  ) {
    throw new ValidationError({
      message: `Resultado desconhecido: use "${ALL_VERDICTS}", ${listIds(auditRules.verdicts)}.`,
    });
  }

  const [reading, runs] = await Promise.all([
    findLatestReading(),
    findLatest(selectedScope.id),
  ]);
  // What is open in the chat of each contract, next to it and out of the answer
  const requestsOf = new Map();
  const rows = reading
    ? (
        await database.query({
          text: LATEST_AUDITS,
          values: [
            reading.id,
            AUDITED_STATUSES,
            authorization.visibleCities(user),
          ],
        })
      ).rows.map((row) => {
        const audited = toContract(row);
        requestsOf.set(
          audited,
          pendency.statuses.includes(row.status) ? row.pendency_items : null,
        );
        return audited;
      })
    : [];
  // The cities and developments count the contracts of the group, like the rest of the answer
  const place = contract.narrow(
    rows.filter((row) => selectedScope.statuses.includes(row.status)),
    { city, development },
  );
  const inPlace = rows.filter(
    (row) =>
      (place.city === null || row.city === place.city) &&
      (place.development === null || row.development === place.development),
  );
  const inScope = place.contracts;
  const shown =
    verdict === ALL_VERDICTS
      ? inScope
      : inScope.filter((row) => row.verdict === verdict);

  return {
    latestReading: reading && {
      id: reading.id,
      finished_at: reading.finished_at.toISOString(),
      // When the contracts shown were read: of the city chosen, or the oldest time of the user's cities
      position_at: readingPosition.positionOf(reading, (item) =>
        place.city
          ? item.name === place.city
          : authorization.canSeeCity(user, item.code),
      ),
    },
    latestRun:
      runs.latest &&
      authorization.filterOutput(user, "read:audit_run", runs.latest),
    latestDoneRun:
      runs.latestDone &&
      authorization.filterOutput(user, "read:audit_run", runs.latestDone),
    cities: place.cities,
    city: place.city,
    developments: place.developments,
    development: place.development,
    scope: selectedScope.id,
    scope_counts: Object.fromEntries(
      SCOPES.map(({ id, statuses }) => [
        id,
        inPlace.filter((row) => statuses.includes(row.status)).length,
      ]),
    ),
    verdict,
    verdict_counts: {
      [ALL_VERDICTS]: inScope.length,
      ...Object.fromEntries(
        auditRules.verdicts.map(({ id }) => [
          id,
          inScope.filter((row) => row.verdict === id).length,
        ]),
      ),
    },
    finding_counts: countFindings(inScope),
    reviewers: countByReviewer(inScope),
    agreement: compareWithReviewers(inScope, requestsOf),
    contracts: shown.sort(contract.byUnit),
  };
}

function toContract(row) {
  return {
    source_code: Number(row.source_code),
    city: row.city_name,
    development: row.development,
    identifier: row.identifier,
    ...contract.unitOf(row.identifier),
    broker: row.broker,
    reviewer: row.reviewer,
    status: row.status,
    sent_at: row.sent_at.toISOString(),
    verdict: row.verdict ?? "unaudited",
    findings: row.findings ?? [],
    facts: row.facts,
    audited_at: row.audited_at?.toISOString() ?? null,
    error: row.error,
    checked_at: row.checked_at?.toISOString() ?? null,
  };
}

// How many contracts have each finding, the most common first: { key, label, group, count }. A document
// that may be attached under another type is not counted.
function countFindings(contracts) {
  const counts = new Map();

  for (const row of contracts) {
    const seen = new Set();

    for (const finding of row.findings.filter(auditRules.isCertain)) {
      const key = auditRules.keyOf(finding);

      if (seen.has(key)) {
        continue;
      }

      seen.add(key);
      const count = counts.get(key) ?? {
        key,
        label: auditRules.describeKind(finding),
        group: auditRules.groupOf(finding),
        count: 0,
      };
      count.count++;
      counts.set(key, count);
    }
  }

  return [...counts.values()].sort(
    (first, second) =>
      second.count - first.count || collator.compare(first.label, second.label),
  );
}

// Each attendant's contracts by verdict, the ones with more findings first: { reviewer, total,
// findings, clear, unknown, unaudited }. A contract without an attendant goes under null.
function countByReviewer(contracts) {
  const reviewers = new Map();

  for (const row of contracts) {
    const reviewer = reviewers.get(row.reviewer) ?? {
      reviewer: row.reviewer,
      total: 0,
      findings: 0,
      clear: 0,
      unknown: 0,
      unaudited: 0,
    };

    reviewer.total++;
    reviewer[row.verdict]++;
    reviewers.set(row.reviewer, reviewer);
  }

  return [...reviewers.values()].sort(
    (first, second) =>
      second.findings - first.findings ||
      second.total - first.total ||
      collator.compare(first.reviewer ?? "", second.reviewer ?? ""),
  );
}

// The audit next to what the reviewers ask for in the chat, subject by subject, over the contracts with
// both the chat and the registration read: { compared, subjects: [{ subject, label, asked, matched,
// beyond, audit_only }] }. asked: contracts where a reviewer asks for the subject; matched: the audit
// points at it too; beyond: the request is about a document that is attached (old, unreadable,
// different), which the audit cannot see; audit_only: the audit is sure of it and no reviewer asked.
function compareWithReviewers(contracts, requestsOf) {
  const compared = contracts
    .filter((row) => row.facts?.person === "found")
    .map((row) => ({ row, requests: requestsOf.get(row) ?? null }))
    .filter(({ requests }) => requests !== null)
    .map(({ row, requests }) => ({
      findings: row.findings,
      company: row.facts.company === true,
      requests: requests.map((item) => pendencySubject.classify(item)),
    }));

  const subjects = auditRules.subjects.map(({ id, companyOnly }) => {
    const counts = {
      subject: id,
      label: pendencySubject.find(id).label,
      asked: 0,
      matched: 0,
      beyond: 0,
      audit_only: 0,
    };

    for (const { findings, company, requests } of compared) {
      // A person's request that names a company's articles is about something else
      if (companyOnly && !company) {
        continue;
      }

      const asked = requests.filter(({ subject }) => subject === id);
      const pointed = findings.filter(
        (finding) => auditRules.subjectOf(finding) === id,
      );

      if (
        asked.some(({ nature }) => auditRules.speaksOf(id, nature, { company }))
      ) {
        counts.asked++;
        counts.matched += Number(pointed.length > 0);
      } else if (asked.length > 0) {
        counts.beyond++;
      } else if (pointed.some(auditRules.isCertain)) {
        counts.audit_only++;
      }
    }

    return counts;
  });

  return {
    compared: compared.length,
    subjects: subjects.filter(
      ({ asked, beyond, audit_only: auditOnly }) =>
        asked + beyond + auditOnly > 0,
    ),
  };
}

function readLimit() {
  const value = Number(process.env.AUDIT_RUN_LIMIT);
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_RUN_LIMIT;
}

function readDaytimeLimit() {
  const value = Number(process.env.DAYTIME_AUDIT_CONTRACTS);
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_DAYTIME_LIMIT;
}

function listIds(items) {
  return items.map(({ id }) => `"${id}"`).join(", ");
}

async function findLatestReading() {
  const result = await database.query(LATEST_READING);
  return result.rows[0] ?? null;
}

async function recordFailure(runId, error) {
  const publicError =
    error instanceof SourceError ||
    error instanceof ServiceError ||
    error instanceof ValidationError
      ? error
      : new InternalServerError({ cause: error });

  console.error(
    `[worker] audit run ${runId} failed: ${publicError.message}`,
    publicError instanceof InternalServerError ? error : "",
  );

  const { name, message, action } = publicError.toJSON();
  await saveFailure(runId, { name, message, action });
}

async function saveFailure(runId, error) {
  await database.query({
    text: "UPDATE audit_runs SET status = 'failed', error = $2, finished_at = now() WHERE id = $1;",
    values: [runId, JSON.stringify(error)],
  });
}

const INTERRUPTED = {
  name: "InterruptedError",
  message:
    "A auditoria dos cadastros parou no meio porque o worker foi desligado ou parado.",
  action:
    "O que já foi auditado ficou salvo. Clique em Auditar cadastros para continuar.",
};

// A run the worker was doing when it stopped would stay "running" forever
async function failInterrupted() {
  await database.query({
    text: "UPDATE audit_runs SET status = 'failed', error = $1, finished_at = now() WHERE status = 'running';",
    values: [JSON.stringify(INTERRUPTED)],
  });
}

function noReading() {
  return new ValidationError({
    message:
      "Ainda não há leitura concluída para saber quais contratos auditar.",
    action:
      "Clique em Ler agora na conferência de contratos e peça a auditoria de novo.",
  });
}

function serialize(row) {
  return Object.fromEntries(
    Object.entries(row).map(([key, value]) => [
      key,
      value instanceof Date ? value.toISOString() : value,
    ]),
  );
}

const audit = {
  request,
  requestAfterSweep,
  requestDaytime,
  auditContract,
  findRecent,
  findById,
  findLatest,
  listLatest,
  run,
  failInterrupted,
};

export default audit;
