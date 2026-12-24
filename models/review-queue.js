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
import attendants from "#models/attendants.js";
import authorization from "#models/authorization.js";
import calendar from "#models/calendar.js";
import contractRows from "#models/contract-rows.js";
import contractStatus from "#models/contract-status.js";
import distributionRules from "#models/distribution-rules.js";

// The review queue: the contracts awaiting review and the ones in review, read again without the rest of
// the list, to see them as they are now and before handing them out. The source's search brings the
// contracts of one status, so a city takes one request for each status when they fit in a page. The
// contracts that left those statuses since the latest reading are read again too, each by its code, so
// none stays in a list it is no longer in. Their chats and signatures are left for the readings.
// The contracts go on belonging to the latest reading, and every other one stays as it saw them.
// Before a distribution (for_distribution) it also reads who may receive the contracts of those cities,
// with the limits, and the contracts in review of every other city: the source counts them all against
// each attendant's limit.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const QUEUE_STATUSES = contractStatus.list
  .filter((status) => status.inQueue)
  .map((status) => status.id);

// A distribution takes the refresh made for one that ended this long ago or less, instead of asking for
// another: with every city, one takes minutes
const FRESH_MINUTES = 2;

const PUBLIC_COLUMNS =
  "id, status, cities, error, created_at, started_at, finished_at";

const LATEST_READING =
  "FROM readings WHERE status = 'done' ORDER BY finished_at DESC LIMIT 1";

const INTERRUPTED = {
  name: "InterruptedError",
  message:
    "A atualização da fila parou no meio porque o worker foi desligado ou parado.",
  action: 'Clique em "Atualizar fila" de novo.',
};

// Creates a refresh of the queue of some cities ({ cities: [names] }), or of every city the user sees, and
// hands it to the worker; { refresh, created: false } with the one already on its way when it covers the
// same cities, or, for a distribution (for_distribution: true), with the one that did a moment ago. While
// a whole reading is on its way there is none: it brings the queue too.
async function request(input, user) {
  const forDistribution = input?.for_distribution === true;
  const cityCodes = await cityCodesOf(input?.cities, user);
  const existing =
    (await findActive(cityCodes, null, { forDistribution })) ??
    (forDistribution ? await findFresh(cityCodes) : null);

  if (existing) {
    return { refresh: existing, created: false };
  }

  const { rows } = await database.query(`
    SELECT
      EXISTS (SELECT 1 FROM readings WHERE status = 'done') AS known,
      EXISTS (SELECT 1 FROM readings WHERE status IN ('queued', 'running')) AS reading;
  `);

  if (rows[0].reading) {
    throw new ValidationError({
      message: "Há uma leitura de todos os contratos em andamento.",
      action: "Espere ela terminar: ela traz a fila também.",
    });
  }

  if (!rows[0].known) {
    throw new ValidationError({
      message: "Ainda não há leitura concluída.",
      action:
        "Clique em Ler agora para fazer a primeira. Depois dela dá para atualizar só a fila.",
    });
  }

  return {
    refresh: await enqueue(cityCodes, { forDistribution }),
    created: true,
  };
}

// Asked for by the worker at each time of the queue round (REVIEW_QUEUE_CRON, in infra/queue.js): the
// queue of every city of SOURCE_CITIES, the ones the Terene follows. It does not pile up: with a whole
// reading or another refresh on its way, or with nothing read yet, this time is skipped, and so it is on
// a national holiday and while the profile does not say how to search the contracts of a status. day: the
// day of the round, today unless the job says another.
async function startRound(day = calendar.dayOf(new Date())) {
  if (calendar.holidayOf(day) !== null) {
    return { skipped: "holiday" };
  }

  if (!(await source.searchesStatuses(QUEUE_STATUSES))) {
    return { skipped: "no_search" };
  }

  const { rows } = await database.query(`
    SELECT
      EXISTS (SELECT 1 FROM readings WHERE status = 'done') AS known,
      EXISTS (SELECT 1 FROM readings WHERE status IN ('queued', 'running'))
        OR EXISTS (SELECT 1 FROM review_queue_refreshes WHERE status IN ('queued', 'running'))
        AS busy;
  `);

  if (rows[0].busy) {
    return { skipped: "busy" };
  }

  if (!rows[0].known) {
    return { skipped: "no_reading" };
  }

  return { refresh: await enqueue(null) };
}

// Creates the refresh of those cities (null: every city) and hands it to the worker
async function enqueue(cityCodes, { forDistribution = false } = {}) {
  const inserted = await database.query({
    text: `
      INSERT INTO review_queue_refreshes (city_codes, for_distribution) VALUES ($1, $2)
      RETURNING ${PUBLIC_COLUMNS};
    `,
    values: [cityCodes, forDistribution],
  });
  const [refresh] = inserted.rows;

  try {
    await queue.send(queue.names.reviewQueueRefreshes, {
      refreshId: refresh.id,
    });
  } catch (error) {
    await recordFailure(refresh.id, error);
    throw error;
  }

  return serialize(refresh);
}

async function findById(id) {
  const notFound = new NotFoundError({
    message: "Atualização da fila não encontrada.",
    action: "Verifique se o id da atualização está certo.",
  });

  if (!UUID.test(String(id))) {
    throw notFound;
  }

  const { rows } = await database.query({
    text: `SELECT ${PUBLIC_COLUMNS} FROM review_queue_refreshes WHERE id = $1;`,
    values: [id],
  });

  if (rows.length === 0) {
    throw notFound;
  }

  return serialize(rows[0]);
}

// What the list of contracts says of the queue: when each city's was last read on its own since the
// moment given, by the city's code, and the refresh on its way for the cities the user sees, or null
async function findState(since, user) {
  const [times, active] = await Promise.all([
    database.query({
      text: `
        SELECT city->>'code' AS code, max(city->>'read_at') AS read_at
        FROM review_queue_refreshes, jsonb_array_elements(cities) AS city
        WHERE review_queue_refreshes.started_at > $1 AND city->>'status' = 'done'
          -- Not the ones a distribution read only the contracts in review of
          AND city->>'awaiting' IS NOT NULL
        GROUP BY city->>'code';
      `,
      values: [since],
    }),
    findActive(null, user),
  ]);

  return {
    readAt: new Map(times.rows.map((row) => [row.code, row.read_at])),
    active,
  };
}

// The refresh on its way that reads all of those cities (null: every city). With a user, any one that
// reads a city the user sees. With forDistribution, only one asked for by a distribution.
async function findActive(
  cityCodes,
  user = null,
  { forDistribution = false } = {},
) {
  const { rows } = await database.query({
    text: `
      SELECT ${PUBLIC_COLUMNS} FROM review_queue_refreshes
      WHERE status IN ('queued', 'running')
        AND (for_distribution OR NOT $3::boolean)
        AND (
          city_codes IS NULL
          OR CASE WHEN $2::boolean
            THEN $1::text[] IS NULL OR city_codes && $1::text[]
            ELSE city_codes @> $1::text[]
          END
        )
      ORDER BY created_at
      LIMIT 1;
    `,
    values: [
      user ? authorization.visibleCities(user) : cityCodes,
      user !== null,
      forDistribution,
    ],
  });

  return rows.length > 0 ? serialize(rows[0]) : null;
}

// The latest refresh made for a distribution of all of those cities (null: every city), when it ended a
// moment ago
async function findFresh(cityCodes) {
  const { rows } = await database.query({
    text: `
      SELECT ${PUBLIC_COLUMNS} FROM review_queue_refreshes
      WHERE status = 'done' AND for_distribution
        AND finished_at > now() - make_interval(mins => $2)
        AND (city_codes IS NULL OR city_codes @> $1::text[])
      ORDER BY finished_at DESC
      LIMIT 1;
    `,
    values: [cityCodes, FRESH_MINUTES],
  });

  return rows.length > 0 ? serialize(rows[0]) : null;
}

// The codes of the cities to read: of the ones chosen, or of the ones the user sees (null: every city)
async function cityCodesOf(names, user) {
  const visible = authorization.visibleCities(user);

  if (visible?.length === 0) {
    throw new ValidationError({
      message: "Sua conta ainda não vê nenhuma cidade.",
      action: "Peça a um administrador as cidades que você confere.",
    });
  }

  if (names === undefined || names === null) {
    return visible;
  }

  const { rows } = await database.query(`SELECT cities ${LATEST_READING};`);
  const known = new Map(
    (rows[0]?.cities ?? [])
      .filter(({ code }) => visible === null || visible.includes(code))
      .map(({ code, name }) => [name, code]),
  );

  if (
    !Array.isArray(names) ||
    names.length === 0 ||
    names.some((name) => !known.has(name))
  ) {
    throw new ValidationError({
      message: "Escolha em cities só cidades da última leitura.",
      action: "Sem cities, a atualização é de todas as cidades da conta.",
    });
  }

  return [...new Set(names.map((name) => known.get(name)))];
}

// Run by the worker for each refresh in the queue, one city after the other. Each city is saved as soon
// as it is read, so what was read stays when the next one fails or the worker shuts down (signal).
async function run(refreshId, { signal } = {}) {
  const started = await database.query({
    text: "UPDATE review_queue_refreshes SET status = 'running', started_at = now() WHERE id = $1 AND status = 'queued' RETURNING city_codes, for_distribution;",
    values: [refreshId],
  });

  if (started.rowCount === 0) {
    return;
  }

  const [{ city_codes: cityCodes, for_distribution: asked }] = started.rows;

  try {
    const connection = await source.connect();
    const toRead = connection.cities.filter(
      ({ code }) => cityCodes === null || cityCodes.includes(code),
    );

    if (toRead.length === 0) {
      throw new SourceError({
        message: "Nenhuma das cidades pedidas está em SOURCE_CITIES.",
        action: "Confira SOURCE_CITIES no worker.",
      });
    }

    // With the writes off nobody receives anything: only the queue is read
    const forDistribution = asked && Boolean(connection.writes?.assign);
    const others = forDistribution
      ? connection.cities.filter((city) => !toRead.includes(city))
      : [];
    const { rows } = await database.query(`SELECT cities ${LATEST_READING};`);
    const names = new Map(
      (rows[0].cities ?? []).map(({ code, name }) => [code, name]),
    );
    const cities = [...toRead, ...others].map(({ code }) => ({
      code,
      name: names.get(code) ?? null,
      status: "queued",
      read_at: null,
      awaiting: null,
      in_review: null,
      left: null,
    }));

    for (const [index, city] of [...toRead, ...others].entries()) {
      const wholeQueue = index < toRead.length;
      cities[index].status = "reading";
      await saveCities(database, refreshId, cities);

      const read = await readCity(
        connection,
        city,
        wholeQueue ? QUEUE_STATUSES : [distributionRules.loadStatus],
        signal,
      );

      if (read === null) {
        await saveFailure(refreshId, INTERRUPTED);
        return;
      }

      await saveCity(refreshId, connection, read, () => {
        Object.assign(cities[index], {
          status: "done",
          read_at: read.since.toISOString(),
          awaiting: wholeQueue ? countIn(read.contracts, "awaiting") : null,
          in_review: countIn(read.contracts, "in_review"),
          left: read.left,
        });
        return cities;
      });
      console.log(
        `[worker] review queue ${refreshId} city ${city.code}: ${wholeQueue ? `${cities[index].awaiting} awaiting, ` : ""}${cities[index].in_review} in review, ${read.left} left it (${read.missing.length} no longer in the list)`,
      );

      if (forDistribution && wholeQueue) {
        await readTakers(connection, city, read.contracts);
      }
    }

    if (forDistribution && connection.writes.reviewLimits) {
      const limits = await connection.readReviewLimits();

      for (const { code } of toRead) {
        await attendants.saveLimits(code, limits);
      }
    }

    await database.query({
      text: "UPDATE review_queue_refreshes SET status = 'done', finished_at = now() WHERE id = $1;",
      values: [refreshId],
    });
  } catch (error) {
    await recordFailure(refreshId, error);
  }
}

// Who may receive the city's contracts: the source lists them for a contract awaiting review
async function readTakers(connection, city, contracts) {
  const awaiting = contracts.find((contract) => contract.status === "awaiting");

  if (awaiting) {
    await attendants.save(
      city.code,
      await connection.readAttendants(awaiting.code),
    );
  }
}

// The contracts of one city in those statuses of the queue as the source has them: { since (when they
// began to be read), contracts (the ones in the statuses and the ones that left them), left (how many left
// them), missing (the codes of the ones that left the list itself) }. Null when the worker is shutting
// down.
async function readCity(connection, city, statuses, signal) {
  const since = (await database.query("SELECT now() AS now;")).rows[0].now;
  // The last search that brings a contract is the newest: one taken by a reviewer between the two is in
  // both. One given back between them may be in neither, and is read again below.
  const found = new Map();

  for (const status of statuses) {
    if (signal?.aborted) {
      return null;
    }

    for (const contract of await connection.readStatus(city, status)) {
      found.set(Number(contract.code), contract);
    }
  }

  const known = await database.query({
    text: `
      SELECT
        source_code,
        status = ANY($2::text[]) AS queued,
        count(*) OVER ()::integer AS listed
      FROM contracts
      WHERE city_code = $1 AND last_reading_id = (SELECT id ${LATEST_READING});
    `,
    values: [city.code, statuses],
  });
  const gone = new Set(
    known.rows
      .filter(({ queued }) => queued)
      .map((row) => Number(row.source_code))
      .filter((code) => !found.has(code)),
  );
  const left = gone.size;
  const take = (contract) => {
    found.set(Number(contract.code), contract);
    gone.delete(Number(contract.code));
  };

  // After a day of reviews, a pass over the city's list costs less than a search for each one
  if (left > connection.pagesOf(known.rows[0]?.listed ?? 0)) {
    if (signal?.aborted) {
      return null;
    }

    const pass = await connection.readContracts(city);

    for (const contract of pass.contracts) {
      if (gone.has(Number(contract.code))) {
        take(contract);
      }
    }
  }

  for (const code of [...gone]) {
    if (signal?.aborted) {
      return null;
    }

    const contract = await connection.findContract(code, city.code);

    if (contract) {
      take(contract);
    }
  }

  return { since, contracts: [...found.values()], left, missing: [...gone] };
}

// Saves what was read of a city in one go, with the refresh's cities as update() leaves them. A contract
// the list no longer has leaves the reading, as it would in the next one.
async function saveCity(
  refreshId,
  connection,
  { since, contracts, missing },
  update,
) {
  const client = await database.getNewClient();

  try {
    await client.query("BEGIN;");
    const { rows } = await client.query(`SELECT id ${LATEST_READING};`);

    await contractRows.save(client, contracts, {
      readingId: rows[0].id,
      timeZone: connection.timeZone,
      queueRefreshId: refreshId,
      readSince: since,
    });
    await client.query({
      text: `
        UPDATE contracts SET last_reading_id = NULL
        WHERE source_code = ANY($1::bigint[]) AND (refreshed_at IS NULL OR refreshed_at < $2);
      `,
      values: [missing, since],
    });
    await saveCities(client, refreshId, update());
    await client.query("COMMIT;");
  } catch (error) {
    // With a broken connection the rollback fails too, and the original error is the one that matters
    await client.query("ROLLBACK;").catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

async function saveCities(client, refreshId, cities) {
  await client.query({
    text: "UPDATE review_queue_refreshes SET cities = $2 WHERE id = $1;",
    values: [refreshId, JSON.stringify(cities)],
  });
}

function countIn(contracts, status) {
  return contracts.filter((contract) => contract.status === status).length;
}

async function recordFailure(refreshId, error) {
  const publicError =
    error instanceof SourceError || error instanceof ServiceError
      ? error
      : new InternalServerError({ cause: error });

  console.error(
    `[worker] review queue ${refreshId} failed: ${publicError.message}`,
    publicError instanceof InternalServerError ? error : "",
  );

  const { name, message, action } = publicError.toJSON();
  await saveFailure(refreshId, { name, message, action });
}

async function saveFailure(refreshId, error) {
  await database.query({
    text: "UPDATE review_queue_refreshes SET status = 'failed', error = $2, finished_at = now() WHERE id = $1;",
    values: [refreshId, JSON.stringify(error)],
  });
}

// A refresh the worker was running when it stopped would stay "running" forever
async function failInterrupted() {
  await database.query({
    text: "UPDATE review_queue_refreshes SET status = 'failed', error = $1, finished_at = now() WHERE status = 'running';",
    values: [JSON.stringify(INTERRUPTED)],
  });
}

function serialize(refresh) {
  return Object.fromEntries(
    Object.entries(refresh).map(([key, value]) => [
      key,
      value instanceof Date ? value.toISOString() : value,
    ]),
  );
}

const reviewQueue = {
  request,
  startRound,
  findById,
  findState,
  run,
  failInterrupted,
};

export default reviewQueue;
