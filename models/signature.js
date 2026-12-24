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
import cityCounters from "#models/city-counters.js";
import contractStatus from "#models/contract-status.js";
import integration from "#models/integration.js";
import reviewRules from "#models/review-rules.js";
import sourceLimit from "#models/source-limit.js";
import stillness from "#models/stillness.js";

// The team approves a contract only after the broker and the buyer signed it, so the sweep looks at the
// approved ones, and at the ones with a pendência, which may go out for signing before it is solved
// (the statuses "withSignature"). The list of signature requests says, for every contract at once, which request is the
// latest and whether it finished; only the detail of an open request says who signed it, one request
// at a time, so the sweep reads the details of the open requests that may still lack the broker or the
// buyer. A signature never comes undone, so a request where both signed is not read again. The nightly
// sweep leaves for another night the requests that have been still for days (nightsApart).
const CHECKED_STATUSES = contractStatus.list
  .filter((status) => status.withSignature)
  .map((status) => status.id);
// The nightly sweep also looks at every contract the review bot gives an opinion of: one in review can
// only be said ready to approve with both signatures seen
const NIGHTLY_STATUSES = [
  ...new Set([...CHECKED_STATUSES, ...reviewRules.statuses]),
];
// After a refusal the wait before the next detail grows with each refusal in a row
const MAX_BACKOFF_MS = 30_000;
const MAX_FAILURES_IN_A_ROW = 8;
const RECENT_LIMIT = 20;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// States read from a request's detail: while the request is the same, a refused detail keeps them.
// "missing_broker" is only in the sweeps before the broker counted as signed after the buyer; the next
// sweep reads those again.
const DETAIL_STATES = new Set([
  "missing_both",
  "missing_broker",
  "missing_buyer",
  "company_only",
]);

// Where only the detail of the open request can tell if something changed
const OPEN_STATES = new Set([
  "missing_both",
  "missing_broker",
  "missing_buyer",
  "unavailable",
]);

const PUBLIC_COLUMNS = `
  id, status, only_cities, reading_id, reading_finished_at, contract_count, listed_count, target_count,
  checked_count, failed_count, waiting_count, unknown_signers, cities, error, created_at, started_at,
  finished_at
`;

const LATEST_READING =
  "SELECT id, finished_at FROM readings WHERE status = 'done' ORDER BY finished_at DESC LIMIT 1;";

const APPROVED_CONTRACTS = `
  SELECT
    contracts.id, contracts.source_code, contracts.city_code, contracts.broker, contracts.sent_at,
    ${stillness.movedAt()} AS moved_at,
    contract_signatures.state, contract_signatures.request_code,
    contract_signatures.broker AS broker_side, contract_signatures.buyer AS buyer_side,
    contract_signatures.company AS company_side, contract_signatures.checked_at,
    contract_signatures.changed_at, contract_signatures.error
  FROM contracts
  LEFT JOIN contract_signatures ON contract_signatures.contract_id = contracts.id
  WHERE contracts.last_reading_id = $1 AND contracts.status = ANY($2::text[])
    AND ($3::text[] IS NULL OR contracts.city_code = ANY($3::text[]));
`;

// changed_at stays while the same request shows the same sides
const SAVE_STATE = `
  INSERT INTO contract_signatures (
    contract_id, state, request_code, broker, buyer, company, error, checked_at, changed_at, sweep_id
  )
  SELECT contract_id, state, request_code, broker, buyer, company, NULL, now(), now(), $2::uuid
  FROM jsonb_to_recordset($1::jsonb) AS saved (
    contract_id uuid,
    state text,
    request_code bigint,
    broker text,
    buyer text,
    company text
  )
  ON CONFLICT (contract_id) DO UPDATE SET
    state = EXCLUDED.state,
    request_code = EXCLUDED.request_code,
    broker = EXCLUDED.broker,
    buyer = EXCLUDED.buyer,
    company = EXCLUDED.company,
    error = NULL,
    checked_at = EXCLUDED.checked_at,
    changed_at = CASE
      WHEN (
        contract_signatures.state, contract_signatures.request_code, contract_signatures.broker,
        contract_signatures.buyer, contract_signatures.company
      ) IS DISTINCT FROM (
        EXCLUDED.state, EXCLUDED.request_code, EXCLUDED.broker, EXCLUDED.buyer, EXCLUDED.company
      ) THEN EXCLUDED.changed_at
      ELSE contract_signatures.changed_at
    END,
    sweep_id = EXCLUDED.sweep_id
`;

// The sweep's cities with the requests each one left for another day ($3, { code: count })
const WAITING_BY_CITY = `COALESCE(
  (
    SELECT jsonb_agg(
      jsonb_set(city, '{waiting_count}', to_jsonb(COALESCE(($3::jsonb->>(city->>'code'))::integer, 0)))
      ORDER BY position
    )
    FROM jsonb_array_elements(cities) WITH ORDINALITY AS element(city, position)
  ),
  cities
)`;

// Creates a sweep and hands it to the worker, or returns the one already queued or running. The
// nightly one leaves the still requests for another night (nightly); the launch round's looks at the
// contracts of its cities only (onlyCities). Both look at the contracts on their way too (onTheirWay).
async function request({
  nightly = false,
  onTheirWay = false,
  onlyCities = null,
} = {}) {
  if (!(await findLatestReading())) {
    throw noReading();
  }

  // Between the insert and the select the active sweep can finish, so it tries again
  for (let attempt = 1; attempt <= 3; attempt++) {
    const inserted = await database.query({
      text: `INSERT INTO signature_sweeps (only_cities) VALUES ($1) ON CONFLICT DO NOTHING RETURNING ${PUBLIC_COLUMNS};`,
      values: [onlyCities],
    });

    if (inserted.rowCount === 1) {
      const [sweep] = inserted.rows;

      try {
        await queue.send(queue.names.signatureSweeps, {
          sweepId: sweep.id,
          ...(nightly ? { nightly } : {}),
          ...(onTheirWay ? { onTheirWay } : {}),
        });
      } catch (error) {
        await recordFailure(sweep.id, error);
        throw error;
      }

      return { sweep: serialize(sweep), created: true };
    }

    const active = await database.query(
      `SELECT ${PUBLIC_COLUMNS} FROM signature_sweeps WHERE status IN ('queued', 'running') LIMIT 1;`,
    );

    if (active.rowCount === 1) {
      return { sweep: serialize(active.rows[0]), created: false };
    }
  }

  throw new ServiceError({
    message: "Não deu para pôr a verificação das assinaturas na fila.",
  });
}

async function findRecent() {
  const result = await database.query(
    `SELECT ${PUBLIC_COLUMNS} FROM signature_sweeps ORDER BY created_at DESC LIMIT ${RECENT_LIMIT};`,
  );

  return result.rows.map(serialize);
}

async function findById(id) {
  const notFound = new NotFoundError({
    message: "Verificação de assinaturas não encontrada.",
    action: "Verifique se o id da verificação está certo.",
  });

  if (!UUID.test(String(id))) {
    throw notFound;
  }

  const result = await database.query({
    text: `SELECT ${PUBLIC_COLUMNS} FROM signature_sweeps WHERE id = $1;`,
    values: [id],
  });

  if (result.rowCount === 0) {
    throw notFound;
  }

  return serialize(result.rows[0]);
}

// The latest sweep, whatever its status, and the latest one that finished well
async function findLatest() {
  const [latest, latestDone] = await Promise.all([
    database.query(
      `SELECT ${PUBLIC_COLUMNS} FROM signature_sweeps ORDER BY created_at DESC LIMIT 1;`,
    ),
    database.query(
      `SELECT ${PUBLIC_COLUMNS} FROM signature_sweeps WHERE status = 'done' ORDER BY finished_at DESC LIMIT 1;`,
    ),
  ]);
  const first = (result) => (result.rows[0] ? serialize(result.rows[0]) : null);

  return { latest: first(latest), latestDone: first(latestDone) };
}

// How many nights apart the nightly sweep reads the detail of an open request, by how long the contract
// and its signatures have been still, or the external system has been refusing to show them. at: the
// moment of the sweep; moved_at: the last change of status up to then.
function nightsApart({ sent_at, moved_at, changed_at }, at) {
  return stillness.nightsApart(
    stillness.latest(sent_at, moved_at, changed_at),
    at,
  );
}

function movedSinceChecked({ moved_at, checked_at }) {
  return moved_at !== null && checked_at !== null && moved_at >= checked_at;
}

// Whether the state last seen still counts at the moment of a reading. The list of requests confirms
// every night the ones it can tell on its own; an open request waits for its night.
function stands(contract, at) {
  return stillness.stands(
    contract.checked_at,
    OPEN_STATES.has(contract.state) && !movedSinceChecked(contract)
      ? nightsApart(contract, at)
      : 1,
    at,
  );
}

// Run by the worker for each sweep in the queue. The nightly one leaves the still requests for another
// night; one asked for on the screen, or by the launch round, reads every open request. The signal stops
// it between two requests when the worker shuts down; whatever it saved until then stays.
async function run(
  sweepId,
  { signal, onTheirWay = false, nightly = false } = {},
) {
  const started = await database.query({
    text: "UPDATE signature_sweeps SET status = 'running', started_at = now() WHERE id = $1 AND status = 'queued' RETURNING id, only_cities;",
    values: [sweepId],
  });

  if (started.rowCount === 0) {
    return;
  }

  const onlyCities = started.rows[0].only_cities;

  let connection;

  try {
    const reading = await findLatestReading();

    if (!reading) {
      throw noReading();
    }

    connection = await source.connect();
    const listed = await connection.readSignatureRequests({
      cityCodes: onlyCities,
    });
    await integration.save(listed.integrations);
    const contracts = (
      await database.query({
        text: APPROVED_CONTRACTS,
        values: [
          reading.id,
          onTheirWay ? NIGHTLY_STATUSES : CHECKED_STATUSES,
          onlyCities,
        ],
      })
    ).rows;
    const plan = planSweep(contracts, listed.contracts, { nightly });

    await database.query({
      text: `
        UPDATE signature_sweeps
        SET reading_id = $2, reading_finished_at = $3, contract_count = $4, listed_count = $5,
          target_count = $6, cities = $7
        WHERE id = $1;
      `,
      values: [
        sweepId,
        reading.id,
        reading.finished_at,
        contracts.length,
        plan.listedCount,
        plan.targets.length,
        JSON.stringify(plan.cities),
      ],
    });
    await database.query({
      text: `${SAVE_STATE};`,
      values: [JSON.stringify(plan.settled), sweepId],
    });

    console.log(
      `[worker] signature sweep ${sweepId}: ${contracts.length} contracts to check, ${plan.listedCount} in the list of requests (${listed.complete ? "complete" : "incomplete"}), ${plan.settled.length} settled by the list, ${plan.targets.length} requests to read${
        plan.left > 0 ? `, ${plan.left} still ones left for another night` : ""
      }, ${listed.integrations.size} with the ERP integration`,
    );

    const outcome = await checkTargets({
      sweepId,
      connection,
      targets: plan.targets,
      signal,
    });

    await database.query({
      text: `
        UPDATE signature_sweeps
        SET status = 'done', finished_at = now(), waiting_count = $2, cities = ${WAITING_BY_CITY}
        WHERE id = $1;
      `,
      values: [
        sweepId,
        outcome.waiting.length,
        JSON.stringify(countByCity(outcome.waiting)),
      ],
    });

    console.log(
      `[worker] signature sweep ${sweepId}: done, ${outcome.checked} requests read, ${outcome.failed} refused, ${outcome.unknownSigners} signers the profile does not know${
        outcome.waiting.length > 0
          ? `, ${outcome.waiting.length} left for another day (daily limit)`
          : ""
      }`,
    );
  } catch (error) {
    if (signal?.aborted) {
      await saveFailure(sweepId, INTERRUPTED);
      return;
    }

    await recordFailure(sweepId, error);
  }

  // The connection, or none when it could not sign in: the worker keeps the bot's opinions after a sweep
  // that looked at the signatures
  return connection;
}

// One contract on its own, for the refresh button: its requests searched by its code in the list of its
// city, with where it stands with the ERP, and the detail of the latest one when it is still open. A
// refused detail is saved as in a sweep; any other failure goes up to the refresh.
async function checkContract(connection, contract) {
  const listed = await connection.findSignatureRequests(
    contract.source_code,
    contract.city_code,
  );

  // Out of the list (it covers the last 366 days), the contract keeps what was saved before
  if (listed === null) {
    return;
  }

  if (listed.integration !== null) {
    await integration.save(
      new Map([[Number(contract.source_code), listed.integration]]),
    );
  }

  const request = latestRequest(listed.requests);

  if (!request || request.status === "finished") {
    await database.query({
      text: `${SAVE_STATE};`,
      values: [
        JSON.stringify([
          request
            ? settledState(contract, "signed", request.code, "signed")
            : settledState(contract, "not_sent", null, null),
        ]),
        null,
      ],
    });
    return;
  }

  const saved = await database.query({
    text: "SELECT state, request_code FROM contract_signatures WHERE contract_id = $1;",
    values: [contract.id],
  });
  const previous = saved.rows[0];
  const target = {
    contractId: contract.id,
    hasBroker: contract.broker !== null,
    requestCode: request.code,
    keepsState:
      previous !== undefined &&
      Number(previous.request_code) === request.code &&
      DETAIL_STATES.has(previous.state),
  };

  let signers;

  try {
    signers = await connection.readSignatureDetail(request.code);
  } catch (error) {
    if (!(error instanceof SourceError || error instanceof ServiceError)) {
      throw error;
    }

    await saveRefusal(null, target, error.message);
    return;
  }

  await saveDetail(null, target, classify(signers, target.hasBroker));
}

// Settles from the list what it can tell on its own, and leaves the open requests to read, at night
// without the still ones whose night is another. Counts the contracts, the listed ones and the requests
// to read city by city too, for models/city-counters.js.
function planSweep(contracts, listed, { nightly = false } = {}) {
  const at = new Date();
  const settled = [];
  const targets = [];
  const cities = new Map();
  let listedCount = 0;
  let left = 0;

  for (const contract of contracts) {
    const requests = listed.get(Number(contract.source_code));
    const city = cities.get(contract.city_code) ?? {
      code: contract.city_code,
      contract_count: 0,
      listed_count: 0,
      target_count: 0,
      checked_count: 0,
      failed_count: 0,
      waiting_count: 0,
      unknown_signers: 0,
    };

    cities.set(contract.city_code, city);
    city.contract_count++;

    // Out of the list (it covers the last 366 days), the contract keeps what was saved before
    if (requests === undefined) {
      continue;
    }

    listedCount++;
    city.listed_count++;
    const request = latestRequest(requests);
    const sameRequest =
      request !== null &&
      contract.state !== null &&
      Number(contract.request_code) === request.code;

    if (!request) {
      settled.push(settledState(contract, "not_sent", null, null));
    } else if (request.status === "finished") {
      settled.push(settledState(contract, "signed", request.code, "signed"));
    } else if (sameRequest && contract.state === "company_only") {
      settled.push({
        ...settledState(contract, "company_only", request.code, null),
        broker: contract.broker_side,
        buyer: contract.buyer_side,
        company: contract.company_side,
      });
    } else if (nightly && sameRequest && isStill(contract, at)) {
      left++;
    } else {
      city.target_count++;
      targets.push({
        contractId: contract.id,
        cityCode: contract.city_code,
        hasBroker: contract.broker !== null,
        requestCode: request.code,
        keepsState: sameRequest && DETAIL_STATES.has(contract.state),
        lastChecked: sameRequest ? contract.checked_at.getTime() : 0,
      });
    }
  }

  // Requests never read first, then the ones read longest ago
  targets.sort((first, second) => first.lastChecked - second.lastChecked);

  return {
    settled,
    targets,
    left,
    listedCount,
    cities: [...cities.values()].sort((first, second) =>
      first.code.localeCompare(second.code, "en", { numeric: true }),
    ),
  };
}

// Whether the nightly sweep leaves the request it already saw for another night. One refused last time
// that had been seen before is asked for again.
function isStill(contract, at) {
  return (
    OPEN_STATES.has(contract.state) &&
    (contract.error === null || contract.state === "unavailable") &&
    !movedSinceChecked(contract) &&
    !stillness.isDue({
      sourceCode: contract.source_code,
      seenAt: contract.checked_at,
      nights: nightsApart(contract, at),
      at,
    })
  );
}

// The latest request that was not cancelled: a new request has a higher code
function latestRequest(requests) {
  return requests
    .filter((request) => request.status !== "cancelled")
    .reduce(
      (latest, request) =>
        latest === null || request.code > latest.code ? request : latest,
      null,
    );
}

function settledState(contract, state, requestCode, side) {
  return {
    contract_id: contract.id,
    state,
    request_code: requestCode,
    broker: side,
    buyer: side,
    company: side,
  };
}

// Reads the details one at a time and saves each contract as soon as its detail arrives. A sweep takes
// only its share of the day's limit of details (models/source-limit.js): the requests left keep what
// they showed, as waiting, and are the first ones of the next sweep, which reads the ones read longest
// ago first.
async function checkTargets({ sweepId, connection, targets, signal }) {
  const { pauseMs } = connection;
  const outcome = { checked: 0, failed: 0, unknownSigners: 0, waiting: [] };
  let failuresInARow = 0;

  for (const [index, target] of targets.entries()) {
    signal?.throwIfAborted();

    if (!(await sourceLimit.allowsRound("signature_detail"))) {
      outcome.waiting = targets.slice(index);
      break;
    }

    let signers;

    try {
      signers = await connection.readSignatureDetail(target.requestCode);
    } catch (error) {
      if (error instanceof SourceLimitError) {
        outcome.waiting = targets.slice(index);
        break;
      }

      if (!(error instanceof SourceError || error instanceof ServiceError)) {
        throw error;
      }

      failuresInARow++;
      outcome.failed++;
      await saveRefusal(sweepId, target, error.message);

      if (failuresInARow >= MAX_FAILURES_IN_A_ROW) {
        throw new SourceError({
          message: `O sistema de origem recusou ${MAX_FAILURES_IN_A_ROW} pedidos de assinatura seguidos.`,
          action:
            "O que já foi verificado ficou salvo. Tente de novo em alguns minutos.",
        });
      }

      // On top of the pause between two requests (infra/source.js), longer with each refusal in a row
      await sleep(
        Math.min(pauseMs * 4 * failuresInARow, MAX_BACKOFF_MS),
        undefined,
        { signal },
      );
      continue;
    }

    failuresInARow = 0;
    const result = classify(signers, target.hasBroker);
    outcome.checked++;
    outcome.unknownSigners += result.unknownSigners;
    await saveDetail(sweepId, target, result);
  }

  return outcome;
}

// The requests left for another day, city by city, for WAITING_BY_CITY
function countByCity(targets) {
  const counts = {};

  for (const target of targets) {
    counts[target.cityCode] = (counts[target.cityCode] ?? 0) + 1;
  }

  return counts;
}

// Each side of the signature from its signers. A side missing from the request counts as unsigned while
// no later side signed, so a group the profile no longer recognizes shows up as a missing signature,
// never as a signed one; only a contract with no broker in the list needs no broker's signature.
//
// The signing service takes the sides in turn, as every signature structure of the source system lists
// them: the broker, then the buyers and their spouses, then the company (a witness, the seller, the
// second witness). So someone of a later side who signed means the sides before it signed too. When the
// link does not reach someone, the team fixes the contact or marks the signature straight in the signing
// service, and the request keeps that person as not found or waiting: the side counts as signed all the
// same. A contract never lacks only the broker, and a company signature means the buyers are done.
function classify(signers, hasBroker) {
  const sides = { broker: [], buyer: [], company: [] };
  let unknownSigners = 0;

  for (const signer of signers) {
    if (signer.role === "other" || signer.status === "unknown") {
      unknownSigners++;
    }

    sides[signer.role]?.push(signer.status);
  }

  const broker = summarizeSide(sides.broker);
  const buyer = summarizeSide(sides.buyer);
  const company = summarizeSide(sides.company);
  const companyStarted = sides.company.includes("signed");
  const buyerSigned = buyer === "signed" || companyStarted;
  const brokerSigned =
    broker === "signed" ||
    (broker === "absent" && !hasBroker) ||
    sides.buyer.includes("signed") ||
    companyStarted;

  let state = "company_only";

  if (!buyerSigned) {
    state = brokerSigned ? "missing_buyer" : "missing_both";
  }

  return { state, broker, buyer, company, unknownSigners };
}

function summarizeSide(statuses) {
  if (statuses.length === 0) {
    return "absent";
  }

  if (statuses.every((status) => status === "signed")) {
    return "signed";
  }

  if (statuses.includes("unknown")) {
    return "unknown";
  }

  return statuses.includes("not_found") ? "not_found" : "waiting";
}

async function saveDetail(sweepId, target, result) {
  await database.query({
    text: `
      WITH saved AS (${SAVE_STATE})
      UPDATE signature_sweeps
      SET checked_count = checked_count + 1, unknown_signers = unknown_signers + $3,
        cities = ${cityCounters.raise(cityCounters.cityOfContract("$4::uuid"), { checked_count: 1, unknown_signers: "$3::integer" })}
      WHERE id = $2;
    `,
    values: [
      JSON.stringify([
        {
          contract_id: target.contractId,
          state: result.state,
          request_code: target.requestCode,
          broker: result.broker,
          buyer: result.buyer,
          company: result.company,
        },
      ]),
      sweepId,
      result.unknownSigners,
      target.contractId,
    ],
  });
}

// A refused detail keeps what the same request showed before, with the error next to it
async function saveRefusal(sweepId, target, message) {
  const save = target.keepsState
    ? `
      UPDATE contract_signatures SET error = $4, sweep_id = $1
      WHERE contract_id = $2 AND request_code = $3
    `
    : `
      INSERT INTO contract_signatures (
        contract_id, state, request_code, error, checked_at, changed_at, sweep_id
      )
      VALUES ($2, 'unavailable', $3, $4, now(), now(), $1)
      ON CONFLICT (contract_id) DO UPDATE SET
        state = EXCLUDED.state,
        request_code = EXCLUDED.request_code,
        broker = NULL,
        buyer = NULL,
        company = NULL,
        error = EXCLUDED.error,
        checked_at = EXCLUDED.checked_at,
        changed_at = CASE
          WHEN (contract_signatures.state, contract_signatures.request_code)
            IS DISTINCT FROM (EXCLUDED.state, EXCLUDED.request_code)
          THEN EXCLUDED.changed_at
          ELSE contract_signatures.changed_at
        END,
        sweep_id = EXCLUDED.sweep_id
    `;

  await database.query({
    text: `
      WITH saved AS (${save})
      UPDATE signature_sweeps
      SET failed_count = failed_count + 1, cities = ${cityCounters.raise(cityCounters.cityOfContract("$2"), { failed_count: 1 })}
      WHERE id = $1;
    `,
    values: [sweepId, target.contractId, target.requestCode, message],
  });
}

async function findLatestReading() {
  const result = await database.query(LATEST_READING);
  return result.rows[0] ?? null;
}

async function recordFailure(sweepId, error) {
  const publicError =
    error instanceof SourceError ||
    error instanceof ServiceError ||
    error instanceof ValidationError
      ? error
      : new InternalServerError({ cause: error });

  console.error(
    `[worker] signature sweep ${sweepId} failed: ${publicError.message}`,
    publicError instanceof InternalServerError ? error : "",
  );

  const { name, message, action } = publicError.toJSON();
  await saveFailure(sweepId, { name, message, action });
}

async function saveFailure(sweepId, error) {
  await database.query({
    text: "UPDATE signature_sweeps SET status = 'failed', error = $2, finished_at = now() WHERE id = $1;",
    values: [sweepId, JSON.stringify(error)],
  });
}

const INTERRUPTED = {
  name: "InterruptedError",
  message:
    "A verificação das assinaturas parou no meio porque o worker foi desligado ou parado.",
  action:
    "O que já foi verificado ficou salvo. Clique em Verificar assinaturas para continuar.",
};

// A sweep the worker was running when it stopped would stay "running" forever
async function failInterrupted() {
  await database.query({
    text: "UPDATE signature_sweeps SET status = 'failed', error = $1, finished_at = now() WHERE status = 'running';",
    values: [JSON.stringify(INTERRUPTED)],
  });
}

function noReading() {
  return new ValidationError({
    message:
      "Ainda não há leitura concluída para saber quais contratos verificar.",
    action:
      "Clique em Ler agora na conferência de contratos e verifique as assinaturas de novo.",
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

// The statuses whose signatures are checked: "withSignature", or every contract the bot gives an
// opinion of when onTheirWay
function statusesOf({ onTheirWay = false } = {}) {
  return onTheirWay ? NIGHTLY_STATUSES : CHECKED_STATUSES;
}

const signature = {
  checkedStatuses: CHECKED_STATUSES,
  statusesOf,
  stands,
  checkContract,
  request,
  findRecent,
  findById,
  findLatest,
  run,
  failInterrupted,
};

export default signature;
