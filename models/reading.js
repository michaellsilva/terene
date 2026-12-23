import database from "#infra/database.js";
import {
  InternalServerError,
  NotFoundError,
  ServiceError,
  SourceError,
} from "#infra/errors.js";
import queue from "#infra/queue.js";
import source from "#infra/source.js";
import authorization from "#models/authorization.js";
import contractStatus from "#models/contract-status.js";
import pendency from "#models/pendency.js";
import signature from "#models/signature.js";

// The list is read a page at a time while the team works on it. A contract that comes in or leaves
// mid-pass shifts the pages, and a row is read twice or skipped. So the list of a city is valid only
// when two complete passes in a row list the same contracts; statuses may change between them, and the
// latest pass has the newest ones. The worker keeps reading a city until that happens or it reaches this
// many passes, and the reading saves only when every city of SOURCE_CITIES got there.
const MAX_PASSES = 4;
const RECENT_LIMIT = 20;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PUBLIC_COLUMNS = `
  id, status, only_cities, cities, passes, contract_count, totals, unknown_statuses, error,
  created_at, started_at, finished_at,
  chat_total, chat_read, chat_failed, chat_finished_at, chat_error
`;

const SAVE_CONTRACTS = `
  WITH incoming AS (
    SELECT *
    FROM jsonb_to_recordset($1::jsonb) AS contract (
      source_code bigint,
      city_code text,
      city_name text,
      development text,
      identifier text,
      client_name text,
      seller text,
      broker text,
      reviewer text,
      sent_at timestamp,
      status text,
      source_status integer,
      status_since timestamp
    )
  ),
  previous AS (
    SELECT contracts.source_code, contracts.status
    FROM contracts
    JOIN incoming USING (source_code)
  ),
  saved AS (
    INSERT INTO contracts (
      source_code, city_code, city_name, development, identifier, client_name, seller, broker,
      reviewer, sent_at, status, source_status, status_since, last_seen_at, last_reading_id
    )
    SELECT
      source_code, city_code, city_name, development, identifier, client_name, seller, broker,
      reviewer, sent_at AT TIME ZONE $3::text, status, source_status,
      status_since AT TIME ZONE $3::text, now(), $2::uuid
    FROM incoming
    ON CONFLICT (source_code) DO UPDATE SET
      city_code = EXCLUDED.city_code,
      city_name = EXCLUDED.city_name,
      development = EXCLUDED.development,
      identifier = EXCLUDED.identifier,
      client_name = EXCLUDED.client_name,
      seller = EXCLUDED.seller,
      broker = EXCLUDED.broker,
      reviewer = EXCLUDED.reviewer,
      sent_at = EXCLUDED.sent_at,
      status = EXCLUDED.status,
      source_status = EXCLUDED.source_status,
      status_since = EXCLUDED.status_since,
      last_seen_at = EXCLUDED.last_seen_at,
      last_reading_id = EXCLUDED.last_reading_id
    RETURNING id, source_code, status
  )
  INSERT INTO contract_status_changes (contract_id, reading_id, previous_status, status)
  SELECT saved.id, $2::uuid, previous.status, saved.status
  FROM saved
  LEFT JOIN previous USING (source_code)
  WHERE previous.status IS DISTINCT FROM saved.status;
`;

// Creates a reading and hands it to the worker. The nightly one and the launch round's ask for a
// signature sweep when done (sweepAfter). The launch round's reads only some cities (onlyCities): the
// other cities keep the contracts of the reading before.
async function request({ sweepAfter = false, onlyCities = null } = {}) {
  const result = await database.query({
    text: `INSERT INTO readings (only_cities) VALUES ($1) RETURNING ${PUBLIC_COLUMNS};`,
    values: [onlyCities],
  });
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

// What the home page shows the user: the latest reading, whatever its status, and the totals of the
// latest one that finished well, grouped by city and development, of the cities the user sees
async function getSummary(user) {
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

  const shown = (row) =>
    row && authorization.filterOutput(user, "read:reading", serialize(row));
  const shownDone = shown(latestDone);

  return {
    latest: shown(latest),
    latestDone: shownDone,
    developments: shownDone ? groupTotals(shownDone.totals ?? []) : [],
  };
}

// The cities of the latest reading that finished well, { code, name }, for the users page
async function findKnownCities() {
  const result = await database.query(
    "SELECT cities FROM readings WHERE status = 'done' AND cities IS NOT NULL ORDER BY finished_at DESC LIMIT 1;",
  );

  return (result.rows[0]?.cities ?? [])
    .map(({ code, name }) => ({ code, name: name ?? code }))
    .sort((first, second) => first.name.localeCompare(second.name, "pt-BR"));
}

// Run by the worker for each reading in the queue. Once the contracts are saved the reading is done,
// and it goes on to read the chat of the contracts with a pendência, unless the chats are out of this
// reading (READING_CHATS); the signal stops that between two chats when the worker shuts down.
async function collect(readingId, { signal, sweepAfter = false } = {}) {
  const started = await database.query({
    text: "UPDATE readings SET status = 'running', started_at = now() WHERE id = $1 AND status = 'queued' RETURNING id, only_cities;",
    values: [readingId],
  });

  if (started.rowCount === 0) {
    return;
  }

  // The scheduled readings (sweepAfter: the nightly one, of every city, and the launch round's, of its
  // cities) read the chat and the signatures of every contract on its way too, for the review bot's
  // opinion and the menu of actions. One asked for on the screen reads the chats of the contracts with
  // a pendência only.
  const onlyCities = started.rows[0].only_cities;
  const connection = await readAndSave(readingId, {
    scheduled: sweepAfter,
    onlyCities,
  });
  const onTheirWay = readsOnTheirWay(connection, sweepAfter);
  const nightly = sweepAfter && onlyCities === null;

  if (readsChats(connection, nightly)) {
    await pendency.readChats(readingId, connection, {
      signal,
      onTheirWay,
      cityCodes: onlyCities,
      // The nightly reading, of every city, reads every chat again
      everyChat: nightly,
    });
  }

  if (connection && sweepAfter && !signal?.aborted) {
    try {
      await signature.request(
        onlyCities === null
          ? { auditAfter: true, onTheirWay }
          : { onlyCities, onTheirWay },
      );
    } catch (error) {
      console.error(
        `[worker] reading ${readingId}: the signature sweep after it was not queued: ${error.message}`,
      );
    }
  }
}

// READING_CHATS says which readings read the chats. Left out or "on", every one. "night", only the
// nightly reading, of every city, which reads every chat as it always did, outside business hours:
// the readings of the day (asked for on the screen, the launch round's) count the contracts from the
// list alone, and each contract keeps the pendência the night read. "off", or any other value, none,
// the nightly one included. Whatever the value, the "Atualizar" of a row and the review bot read the
// chat of their contract.
function readsChats(connection, nightly) {
  if (connection?.readsChat !== true) {
    return false;
  }

  const chats = (process.env.READING_CHATS ?? "on").trim();

  return chats === "on" || (chats === "night" && nightly);
}

// The bot only has an opinion where the registrations are audited: without that in the profile, a
// scheduled reading reads what any other reading does
function readsOnTheirWay(connection, scheduled) {
  return scheduled && connection?.readsRegistration === true;
}

// The connection, to read the chats with, once the contracts are saved; null when the reading failed.
// The cities are read one after the other, and the reading keeps where each one stands for the page:
// its name once the list shows it, its passes, and "reading", "done" or "mismatched". It keeps each
// city's launch date too (SOURCE_LAUNCH_DATES), where the reports start. With onlyCities, only those
// are read.
async function readAndSave(
  readingId,
  { scheduled = false, onlyCities = null } = {},
) {
  try {
    const connection = await source.connect();
    const toRead = onlyCities
      ? connection.cities.filter((city) => onlyCities.includes(city.code))
      : connection.cities;

    if (toRead.length === 0) {
      throw new SourceError({
        message: `Nenhuma das cidades pedidas (${onlyCities.join(", ")}) está em SOURCE_CITIES.`,
        action: "Confira SOURCE_CITIES e SOURCE_LAUNCH_DATES no worker.",
      });
    }

    const cities = toRead.map((city) => ({
      code: city.code,
      developments: city.developments,
      launch_date: city.launchDate,
      name: null,
      status: "queued",
      passes: 0,
      contract_count: null,
    }));
    const progress = { cities, passes: 0 };
    const contracts = [];

    for (const [index, city] of toRead.entries()) {
      cities[index].status = "reading";
      await saveProgress(readingId, progress);

      const pass = await readUntilTwoPassesMatch(
        readingId,
        connection,
        city,
        (current) => {
          cities[index].passes++;
          cities[index].name ??= current.cityName;
          progress.passes++;
          return saveProgress(readingId, progress);
        },
      );

      if (!pass) {
        cities[index].status = "mismatched";
        await saveProgress(readingId, progress);
        await database.query({
          text: "UPDATE readings SET status = 'mismatched', finished_at = now() WHERE id = $1;",
          values: [readingId],
        });
        console.warn(
          `[worker] reading ${readingId}: no two passes in a row of city ${city.code} matched after ${MAX_PASSES} passes`,
        );
        return null;
      }

      cities[index].status = "done";
      cities[index].contract_count = pass.contracts.length;
      contracts.push(...pass.contracts);
    }

    await saveProgress(readingId, progress);
    await save(readingId, connection, contracts, cities, {
      onTheirWay: readsOnTheirWay(connection, scheduled),
      partial: onlyCities !== null,
      nightly: scheduled && onlyCities === null,
    });
    return connection;
  } catch (error) {
    await recordFailure(readingId, error);
    return null;
  }
}

async function saveProgress(readingId, { cities, passes }) {
  await database.query({
    text: "UPDATE readings SET cities = $2, passes = $3 WHERE id = $1;",
    values: [readingId, JSON.stringify(cities), passes],
  });
}

async function readUntilTwoPassesMatch(readingId, connection, city, onPass) {
  let previous = null;

  for (let passNumber = 1; passNumber <= MAX_PASSES; passNumber++) {
    const current = await connection.readContracts(city);
    await onPass(current);

    console.log(
      `[worker] reading ${readingId} city ${city.code} pass ${passNumber}: ${describePass(current, previous)}`,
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
  const leftOut = [
    current.leftOut > 0
      ? ` (${current.leftOut} of other developments left out)`
      : "",
    current.ignored > 0
      ? ` (${current.ignored} of ignored brokers left out)`
      : "",
  ].join("");
  const shape = current.complete
    ? `${current.contracts.length} contracts${leftOut}, complete`
    : `${current.contracts.length} contracts${leftOut}, incomplete (${current.duplicates} repeated, totals reported ${current.reportedTotals.join("/")})`;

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

// Saves the contracts and closes the reading, with the chats to read and the status codes the profile does
// not know, in all and city by city
async function save(
  readingId,
  connection,
  contracts,
  cities,
  { onTheirWay = false, partial = false, nightly = false } = {},
) {
  const chatStatuses = pendency.statusesOf({ onTheirWay });
  // No chats to read: null, as the pages show a reading without them
  const chatTotalOf = (some) =>
    readsChats(connection, nightly)
      ? some.filter((contract) => chatStatuses.includes(contract.status)).length
      : null;
  const citiesWithCounters = cities.map((city) => {
    const own = contracts.filter((contract) => contract.cityCode === city.code);

    return {
      ...city,
      chat_total: chatTotalOf(own),
      chat_read: 0,
      chat_failed: 0,
      unknown_statuses: unknownStatusesOf(own),
    };
  });

  const rows = contracts.map((contract) => ({
    source_code: contract.code,
    city_code: contract.cityCode,
    city_name: contract.cityName,
    development: contract.development,
    identifier: contract.identifier,
    client_name: contract.clientName,
    seller: contract.seller,
    broker: contract.broker,
    reviewer: contract.reviewer,
    sent_at: contract.sentAt,
    status: contract.status,
    source_status: contract.sourceStatus,
    status_since: contract.statusSince,
  }));

  const client = await database.getNewClient();

  try {
    await client.query("BEGIN;");
    await client.query({
      text: SAVE_CONTRACTS,
      values: [JSON.stringify(rows), readingId, connection.timeZone],
    });

    // A partial reading takes in the contracts of the other cities as the reading before left them,
    // and each of those cities keeps the time it was read
    const carried = partial
      ? await carryOtherCities(
          client,
          readingId,
          connection,
          citiesWithCounters,
        )
      : { cities: [], contracts: [] };
    const everyContract = [...contracts, ...carried.contracts];
    const totals = countByDevelopmentAndStatus(everyContract);
    const unknownStatuses = unknownStatusesOf(everyContract);

    if (unknownStatuses.length > 0) {
      console.warn(
        `[worker] reading ${readingId}: status codes the profile does not know: ${unknownStatuses.join(", ")}`,
      );
    }

    await client.query({
      text: `
        UPDATE readings
        SET status = 'done', contract_count = $2, totals = $3, unknown_statuses = $4, finished_at = now(),
          chat_total = $5, cities = $6
        WHERE id = $1;
      `,
      values: [
        readingId,
        everyContract.length,
        JSON.stringify(totals),
        JSON.stringify(unknownStatuses),
        chatTotalOf(contracts),
        JSON.stringify(
          inSettingOrder(connection, [
            ...citiesWithCounters,
            ...carried.cities,
          ]),
        ),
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

// The cities of SOURCE_CITIES this reading did not read, from the latest reading that finished well:
// their contracts move to this reading as they were, and their entries keep their counters, with
// carried and read_at, the time they were read
async function carryOtherCities(client, readingId, connection, readCities) {
  const previous = (
    await client.query(
      "SELECT id, finished_at, cities FROM readings WHERE status = 'done' ORDER BY finished_at DESC LIMIT 1;",
    )
  ).rows[0];
  const readCodes = new Set(readCities.map((city) => city.code));
  const cities = (previous?.cities ?? [])
    .filter(
      (city) =>
        !readCodes.has(city.code) &&
        connection.cities.some((setting) => setting.code === city.code),
    )
    .map((city) => ({
      ...city,
      carried: true,
      read_at: city.read_at ?? previous.finished_at.toISOString(),
    }));

  if (cities.length === 0) {
    return { cities, contracts: [] };
  }

  // A contract of a broker the readings ignore now stays behind, in the reading that saw it
  const candidates = await client.query({
    text: "SELECT id, broker FROM contracts WHERE last_reading_id = $1 AND city_code = ANY($2::text[]);",
    values: [previous.id, cities.map((city) => city.code)],
  });
  const moved = await client.query({
    text: `
      UPDATE contracts SET last_reading_id = $1
      WHERE id = ANY($2::uuid[])
      RETURNING city_name, development, status, source_status;
    `,
    values: [
      readingId,
      candidates.rows
        .filter(({ broker }) => !connection.ignoresBroker(broker))
        .map(({ id }) => id),
    ],
  });

  return {
    cities,
    contracts: moved.rows.map((row) => ({
      cityName: row.city_name,
      development: row.development,
      status: row.status,
      sourceStatus: row.source_status,
    })),
  };
}

// In the order of SOURCE_CITIES
function inSettingOrder(connection, cities) {
  const order = connection.cities.map((city) => city.code);

  return [...cities].sort(
    (first, second) => order.indexOf(first.code) - order.indexOf(second.code),
  );
}

function unknownStatusesOf(contracts) {
  return [
    ...new Set(
      contracts
        .filter((contract) => contract.status === "unknown")
        .map((contract) => contract.sourceStatus),
    ),
  ].sort((first, second) => first - second);
}

function countByDevelopmentAndStatus(contracts) {
  const counts = new Map();

  for (const { cityName, development, status } of contracts) {
    const key = JSON.stringify([cityName, development, status]);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  return [...counts]
    .map(([key, count]) => {
      const [city, development, status] = JSON.parse(key);
      return { city, development, status, count };
    })
    .sort(
      (first, second) =>
        first.city.localeCompare(second.city) ||
        first.development.localeCompare(second.development) ||
        first.status.localeCompare(second.status),
    );
}

// By city, then the largest development first. The totals of the readings before the cities have none.
function groupTotals(totals) {
  const developments = new Map();

  for (const { city = null, development, status, count } of totals) {
    const key = JSON.stringify([city, development]);
    const group = developments.get(key) ?? {
      city,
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

    developments.set(key, group);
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
        (first.city ?? "").localeCompare(second.city ?? "") ||
        second.total - first.total ||
        first.name.localeCompare(second.name),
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
    message: "A leitura parou no meio porque o worker foi desligado ou parado.",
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
  findKnownCities,
  collect,
  failInterrupted,
};

export default reading;
