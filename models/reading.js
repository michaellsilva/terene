import database from "#infra/database.js";
import {
  InternalServerError,
  NotFoundError,
  ServiceError,
  SourceError,
} from "#infra/errors.js";
import queue from "#infra/queue.js";
import source from "#infra/source.js";
import contractStatus from "#models/contract-status.js";
import pendency from "#models/pendency.js";
import signature from "#models/signature.js";

// The list is read a page at a time while the team works on it. A contract that comes in or leaves
// mid-pass shifts the pages, and a row is read twice or skipped. So a reading is valid only when two
// complete passes in a row list the same contracts; statuses may change between them, and the latest
// pass has the newest ones. The worker keeps reading until that happens or it reaches this many passes.
const MAX_PASSES = 4;
const RECENT_LIMIT = 20;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PUBLIC_COLUMNS = `
  id, status, city_code, passes, contract_count, totals, unknown_statuses, error,
  created_at, started_at, finished_at,
  chat_total, chat_read, chat_failed, chat_finished_at, chat_error
`;

const SAVE_CONTRACTS = `
  WITH incoming AS (
    SELECT *
    FROM jsonb_to_recordset($1::jsonb) AS contract (
      source_code bigint,
      development text,
      identifier text,
      client_name text,
      seller text,
      broker text,
      reviewer text,
      sent_at timestamp,
      status text,
      source_status integer
    )
  ),
  previous AS (
    SELECT contracts.source_code, contracts.status
    FROM contracts
    JOIN incoming USING (source_code)
  ),
  saved AS (
    INSERT INTO contracts (
      source_code, city_code, development, identifier, client_name, seller, broker, reviewer,
      sent_at, status, source_status, last_seen_at, last_reading_id
    )
    SELECT
      source_code, $2::varchar, development, identifier, client_name, seller, broker, reviewer,
      sent_at AT TIME ZONE $4::text, status, source_status, now(), $3::uuid
    FROM incoming
    ON CONFLICT (source_code) DO UPDATE SET
      city_code = EXCLUDED.city_code,
      development = EXCLUDED.development,
      identifier = EXCLUDED.identifier,
      client_name = EXCLUDED.client_name,
      seller = EXCLUDED.seller,
      broker = EXCLUDED.broker,
      reviewer = EXCLUDED.reviewer,
      sent_at = EXCLUDED.sent_at,
      status = EXCLUDED.status,
      source_status = EXCLUDED.source_status,
      last_seen_at = EXCLUDED.last_seen_at,
      last_reading_id = EXCLUDED.last_reading_id
    RETURNING id, source_code, status
  )
  INSERT INTO contract_status_changes (contract_id, reading_id, previous_status, status)
  SELECT saved.id, $3::uuid, previous.status, saved.status
  FROM saved
  LEFT JOIN previous USING (source_code)
  WHERE previous.status IS DISTINCT FROM saved.status;
`;

// Creates a reading and hands it to the worker. The nightly one asks for a signature sweep when done.
async function request({ sweepAfter = false } = {}) {
  const result = await database.query(
    `INSERT INTO readings DEFAULT VALUES RETURNING ${PUBLIC_COLUMNS};`,
  );
  const [reading] = result.rows;

  try {
    await queue.send(queue.names.readings, {
      readingId: reading.id,
      ...(sweepAfter ? { sweepAfter } : {}),
    });
  } catch (error) {
    await recordFailure(reading.id, error);
    throw error;
  }

  return serialize(reading);
}

async function findRecent() {
  const result = await database.query(
    `SELECT ${PUBLIC_COLUMNS} FROM readings ORDER BY created_at DESC LIMIT ${RECENT_LIMIT};`,
  );

  return result.rows.map(serialize);
}

async function findById(id) {
  const notFound = new NotFoundError({
    message: "Leitura não encontrada.",
    action: "Verifique se o id da leitura está certo.",
  });

  if (!UUID.test(String(id))) {
    throw notFound;
  }

  const result = await database.query({
    text: `SELECT ${PUBLIC_COLUMNS} FROM readings WHERE id = $1;`,
    values: [id],
  });

  if (result.rowCount === 0) {
    throw notFound;
  }

  return serialize(result.rows[0]);
}

// What the home page shows: the latest reading, whatever its status, and the totals of the latest one
// that finished well, grouped by development
async function getSummary() {
  const latestResult = await database.query(
    `SELECT ${PUBLIC_COLUMNS} FROM readings ORDER BY created_at DESC LIMIT 1;`,
  );
  const latest = latestResult.rows[0] ?? null;

  let latestDone = latest?.status === "done" ? latest : null;

  if (latest && !latestDone) {
    const doneResult = await database.query(
      `SELECT ${PUBLIC_COLUMNS} FROM readings WHERE status = 'done' ORDER BY finished_at DESC LIMIT 1;`,
    );
    latestDone = doneResult.rows[0] ?? null;
  }

  return {
    latest: latest && serialize(latest),
    latestDone: latestDone && serialize(latestDone),
    developments: latestDone ? groupTotals(latestDone.totals) : [],
  };
}

// Run by the worker for each reading in the queue. Once the contracts are saved the reading is done,
// and it goes on to read the chat of the contracts with a pendência; the signal stops that between two
// chats when the worker shuts down.
async function collect(readingId, { signal, sweepAfter = false } = {}) {
  const started = await database.query({
    text: "UPDATE readings SET status = 'running', started_at = now() WHERE id = $1 AND status = 'queued' RETURNING id;",
    values: [readingId],
  });

  if (started.rowCount === 0) {
    return;
  }

  const connection = await readAndSave(readingId);

  if (connection?.readsChat) {
    await pendency.readChats(readingId, connection, { signal });
  }

  if (connection && sweepAfter && !signal?.aborted) {
    try {
      await signature.request();
    } catch (error) {
      console.error(
        `[worker] reading ${readingId}: the signature sweep after it was not queued: ${error.message}`,
      );
    }
  }
}

// The connection, to read the chats with, once the contracts are saved; null when the reading failed
async function readAndSave(readingId) {
  try {
    const connection = await source.connect();
    await database.query({
      text: "UPDATE readings SET city_code = $2 WHERE id = $1;",
      values: [readingId, connection.city],
    });

    const pass = await readUntilTwoPassesMatch(readingId, connection);

    if (!pass) {
      await database.query({
        text: "UPDATE readings SET status = 'mismatched', finished_at = now() WHERE id = $1;",
        values: [readingId],
      });
      console.warn(
        `[worker] reading ${readingId}: no two passes in a row matched after ${MAX_PASSES} passes`,
      );
      return null;
    }

    await save(readingId, connection, pass.contracts);
    return connection;
  } catch (error) {
    await recordFailure(readingId, error);
    return null;
  }
}

async function readUntilTwoPassesMatch(readingId, connection) {
  let previous = null;

  for (let passNumber = 1; passNumber <= MAX_PASSES; passNumber++) {
    const current = await connection.readContracts();
    await database.query({
      text: "UPDATE readings SET passes = $2 WHERE id = $1;",
      values: [readingId, passNumber],
    });

    console.log(
      `[worker] reading ${readingId} pass ${passNumber}: ${describePass(current, previous)}`,
    );

    if (
      previous?.complete &&
      current.complete &&
      sameContracts(previous, current)
    ) {
      return current;
    }

    previous = current;
  }

  return null;
}

// Both passes come sorted by code
function sameContracts(first, second) {
  return (
    first.contracts.length === second.contracts.length &&
    first.contracts.every(
      (contract, index) => contract.code === second.contracts[index].code,
    )
  );
}

// Counts and field names only: the log never carries a contract's data
function describePass(current, previous) {
  const shape = current.complete
    ? `${current.contracts.length} contracts, complete`
    : `${current.contracts.length} contracts, incomplete (${current.duplicates} repeated, totals reported ${current.reportedTotals.join("/")})`;

  if (!previous) {
    return shape;
  }

  const before = new Map(
    previous.contracts.map((contract) => [contract.code, contract]),
  );
  const after = new Map(
    current.contracts.map((contract) => [contract.code, contract]),
  );
  const added = [...after.keys()].filter((code) => !before.has(code)).length;
  const removed = [...before.keys()].filter((code) => !after.has(code)).length;
  const changedFields = {};

  for (const [code, contract] of after) {
    const old = before.get(code);

    for (const field of old ? Object.keys(contract) : []) {
      if (JSON.stringify(contract[field]) !== JSON.stringify(old[field])) {
        changedFields[field] = (changedFields[field] ?? 0) + 1;
      }
    }
  }

  const changes = Object.entries(changedFields)
    .map(([field, count]) => `${field} ${count}`)
    .join(", ");

  return `${shape}; since the previous pass: ${added} added, ${removed} removed, changed fields: ${changes || "none"}`;
}

async function save(readingId, connection, contracts) {
  const totals = countByDevelopmentAndStatus(contracts);
  const unknownStatuses = [
    ...new Set(
      contracts
        .filter((contract) => contract.status === "unknown")
        .map((contract) => contract.sourceStatus),
    ),
  ].sort((first, second) => first - second);

  if (unknownStatuses.length > 0) {
    console.warn(
      `[worker] reading ${readingId}: status codes the profile does not know: ${unknownStatuses.join(", ")}`,
    );
  }

  const rows = contracts.map((contract) => ({
    source_code: contract.code,
    development: contract.development,
    identifier: contract.identifier,
    client_name: contract.clientName,
    seller: contract.seller,
    broker: contract.broker,
    reviewer: contract.reviewer,
    sent_at: contract.sentAt,
    status: contract.status,
    source_status: contract.sourceStatus,
  }));

  const client = await database.getNewClient();

  try {
    await client.query("BEGIN;");
    await client.query({
      text: SAVE_CONTRACTS,
      values: [
        JSON.stringify(rows),
        connection.city,
        readingId,
        connection.timeZone,
      ],
    });
    await client.query({
      text: `
        UPDATE readings
        SET status = 'done', contract_count = $2, totals = $3, unknown_statuses = $4, finished_at = now(),
          chat_total = $5
        WHERE id = $1;
      `,
      values: [
        readingId,
        contracts.length,
        JSON.stringify(totals),
        JSON.stringify(unknownStatuses),
        connection.readsChat
          ? contracts.filter((contract) =>
              pendency.statuses.includes(contract.status),
            ).length
          : null,
      ],
    });
    await client.query("COMMIT;");
  } catch (error) {
    // With a broken connection the rollback fails too, and the original error is the one that matters
    await client.query("ROLLBACK;").catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

function countByDevelopmentAndStatus(contracts) {
  const counts = new Map();

  for (const { development, status } of contracts) {
    const key = JSON.stringify([development, status]);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  return [...counts]
    .map(([key, count]) => {
      const [development, status] = JSON.parse(key);
      return { development, status, count };
    })
    .sort(
      (first, second) =>
        first.development.localeCompare(second.development) ||
        first.status.localeCompare(second.status),
    );
}

function groupTotals(totals) {
  const developments = new Map();

  for (const { development, status, count } of totals) {
    const group = developments.get(development) ?? {
      name: development,
      total: 0,
      cancelled: 0,
      statuses: [],
    };

    if (contractStatus.find(status).outOfTotals) {
      group.cancelled += count;
    } else {
      group.total += count;
      group.statuses.push({ status, count });
    }

    developments.set(development, group);
  }

  const order = contractStatus.list.map((status) => status.id);

  return [...developments.values()]
    .map((group) => ({
      ...group,
      statuses: group.statuses.sort(
        (first, second) =>
          order.indexOf(first.status) - order.indexOf(second.status),
      ),
    }))
    .sort(
      (first, second) =>
        second.total - first.total || first.name.localeCompare(second.name),
    );
}

async function recordFailure(readingId, error) {
  const publicError =
    error instanceof SourceError || error instanceof ServiceError
      ? error
      : new InternalServerError({ cause: error });

  console.error(
    `[worker] reading ${readingId} failed: ${publicError.message}`,
    publicError instanceof InternalServerError ? error : "",
  );

  const { name, message, action } = publicError.toJSON();
  await database.query({
    text: "UPDATE readings SET status = 'failed', error = $2, finished_at = now() WHERE id = $1;",
    values: [readingId, JSON.stringify({ name, message, action })],
  });
}

// A reading the worker was running when it stopped would stay "running" forever
async function failInterrupted() {
  const error = {
    name: "InterruptedError",
    message: "A leitura parou no meio porque o worker foi desligado.",
    action: 'Clique em "Ler agora" de novo.',
  };

  await database.query({
    text: "UPDATE readings SET status = 'failed', error = $1, finished_at = now() WHERE status = 'running';",
    values: [JSON.stringify(error)],
  });
}

function serialize(reading) {
  return Object.fromEntries(
    Object.entries(reading).map(([key, value]) => [
      key,
      value instanceof Date ? value.toISOString() : value,
    ]),
  );
}

const reading = {
  request,
  findRecent,
  findById,
  getSummary,
  collect,
  failInterrupted,
};

export default reading;
