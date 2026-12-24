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
import pendency from "#models/pendency.js";
import signature from "#models/signature.js";

// One contract read again on its own, by the button on its row or its menu, in a few seconds: its line in
// the contract list, searched by its code; then its chat and its signature, when its status has them
// (with onTheirWay, as the worker asks for a click, the ones of a contract on its way too). For a
// contract awaiting review, with "Direcionar atendimento" in the profile, also who may receive it. The
// rest of the list stays as the latest reading saw it.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PUBLIC_COLUMNS = `
  contract_refreshes.id, contracts.source_code, contract_refreshes.status,
  contract_refreshes.status_before, contract_refreshes.status_after, contract_refreshes.error,
  contract_refreshes.created_at, contract_refreshes.started_at, contract_refreshes.finished_at
`;

const FROM = `
  FROM contract_refreshes
  JOIN contracts ON contracts.id = contract_refreshes.contract_id
`;

// The contract's line as the list shows it now, and its status change when there is one. Every
// statement sees the row as it was before the update, so "previous" keeps the old status.
const SAVE_CONTRACT = `
  WITH previous AS (
    SELECT id, status FROM contracts WHERE id = $1
  ),
  saved AS (
    UPDATE contracts SET
      city_name = $13,
      development = $2,
      identifier = $3,
      client_name = $4,
      seller = $5,
      broker = $6,
      reviewer = $7,
      sent_at = $8::timestamp AT TIME ZONE $9::text,
      status = $10,
      source_status = $11,
      status_since = $14::timestamp AT TIME ZONE $9::text,
      last_seen_at = now(),
      refreshed_at = now()
    WHERE id = $1
    RETURNING id, source_code, city_code, status, broker, client_name
  ),
  changed AS (
    INSERT INTO contract_status_changes (contract_id, refresh_id, previous_status, status)
    SELECT saved.id, $12::uuid, previous.status, saved.status
    FROM saved
    JOIN previous USING (id)
    WHERE previous.status IS DISTINCT FROM saved.status
  )
  SELECT saved.*, previous.status AS status_before
  FROM saved
  JOIN previous USING (id);
`;

const INTERRUPTED = {
  name: "InterruptedError",
  message:
    "A atualização do contrato parou porque o worker foi desligado ou parado.",
  action: "Clique em Atualizar de novo.",
};

// Creates a refresh and hands it to the worker, or returns the one already on its way for the contract.
// A contract of a city the user does not see is not found, as if it were not there.
async function request(input, user) {
  const sourceCode = Number(input?.source_code);

  if (!Number.isSafeInteger(sourceCode) || sourceCode <= 0) {
    throw new ValidationError({
      message: "Informe o código do contrato em source_code.",
      action: 'Envie, por exemplo, { "source_code": 1234 }.',
    });
  }

  const found = await database.query({
    text: "SELECT id, city_code FROM contracts WHERE source_code = $1;",
    values: [sourceCode],
  });

  if (
    found.rowCount === 0 ||
    !authorization.canSeeCity(user, found.rows[0].city_code)
  ) {
    throw new NotFoundError({
      message: "Contrato não encontrado.",
      action:
        "Confira o código: o contrato precisa ter aparecido numa leitura.",
    });
  }

  const contractId = found.rows[0].id;

  // Between the insert and the select the active refresh can finish, so it tries again
  for (let attempt = 1; attempt <= 3; attempt++) {
    const inserted = await database.query({
      text: "INSERT INTO contract_refreshes (contract_id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING id;",
      values: [contractId],
    });

    if (inserted.rowCount === 1) {
      const { id } = inserted.rows[0];

      try {
        await queue.send(queue.names.contractRefreshes, { refreshId: id });
      } catch (error) {
        await recordFailure(id, error);
        throw error;
      }

      return { refresh: await findById(id, user), created: true };
    }

    const active = await database.query({
      text: "SELECT id FROM contract_refreshes WHERE contract_id = $1 AND status IN ('queued', 'running');",
      values: [contractId],
    });

    if (active.rowCount === 1) {
      return {
        refresh: await findById(active.rows[0].id, user),
        created: false,
      };
    }
  }

  throw new ServiceError({
    message: "Não deu para pôr a atualização do contrato na fila.",
  });
}

async function findById(id, user) {
  const notFound = new NotFoundError({
    message: "Atualização de contrato não encontrada.",
    action: "Verifique se o id da atualização está certo.",
  });

  if (!UUID.test(String(id))) {
    throw notFound;
  }

  const result = await database.query({
    text: `
      SELECT ${PUBLIC_COLUMNS} ${FROM}
      WHERE contract_refreshes.id = $1
        AND ($2::text[] IS NULL OR contracts.city_code = ANY($2::text[]));`,
    values: [id, authorization.visibleCities(user)],
  });

  if (result.rowCount === 0) {
    throw notFound;
  }

  return serialize(result.rows[0]);
}

// Run by the worker for each refresh in the queue. A contract action (models/contract-action.js) passes
// the connection it already has. With onTheirWay (the review bot, models/bot-review.js) the chat and the
// signatures of a contract on its way are read whatever its status, as the nightly round does, and of a
// contract awaiting review, who may receive it, unless receivers is false (the reading after a
// "Direcionar atendimento" was written).
async function run(
  refreshId,
  { connection: given, onTheirWay = false, receivers = true } = {},
) {
  const started = await database.query({
    text: "UPDATE contract_refreshes SET status = 'running', started_at = now() WHERE id = $1 AND status = 'queued' RETURNING contract_id;",
    values: [refreshId],
  });

  if (started.rowCount === 0) {
    return;
  }

  try {
    const { rows } = await database.query({
      text: "SELECT id, source_code, city_code, status, broker, client_name FROM contracts WHERE id = $1;",
      values: [started.rows[0].contract_id],
    });
    const stored = rows[0];
    const withChat = (status) =>
      pendency.statusesOf({ onTheirWay }).includes(status);
    const withSignature = (status) =>
      signature.statusesOf({ onTheirWay }).includes(status);
    const connection = given ?? (await source.connect());
    // The two searches by code take a second or more each, so the chat and the signature are read
    // alongside the list, for the status the contract had; again below only if the list changes that
    const readChat = (contract) =>
      connection.readsChat
        ? pendency.readContract(connection, contract)
        : Promise.resolve();
    // What one of them gets is saved even when another is refused
    const [found, ...others] = await Promise.allSettled([
      connection.findContract(stored.source_code, stored.city_code),
      withChat(stored.status) ? readChat(stored) : null,
      withSignature(stored.status)
        ? signature.checkContract(connection, stored)
        : null,
      onTheirWay &&
      receivers &&
      stored.status === "awaiting" &&
      connection.writes?.assign
        ? readAttendants(connection, stored, { limits: !given })
        : null,
    ]);

    if (found.status === "rejected") {
      throw found.reason;
    }

    const listed = found.value;

    if (!listed) {
      throw new SourceError({
        message:
          "O contrato não apareceu na busca da lista do sistema de origem.",
        action:
          "Ele pode ter saído do período que o Terene lê. Clique em Ler agora para conferir a lista toda.",
      });
    }

    const contract = await saveContract(
      refreshId,
      stored.id,
      listed,
      connection.timeZone,
    );
    if (withChat(contract.status) && !withChat(stored.status)) {
      await readChat(contract);
    }

    // Without a broker in the list, the contract needs no broker's signature
    const brokerChanged =
      (stored.broker === null) !== (contract.broker === null);

    if (
      withSignature(contract.status) &&
      (!withSignature(stored.status) || brokerChanged)
    ) {
      await signature.checkContract(connection, contract);
    }

    const refused = others.find((result) => result.status === "rejected");

    if (refused) {
      throw refused.reason;
    }

    await database.query({
      text: `
        UPDATE contract_refreshes
        SET status = 'done', status_before = $2, status_after = $3, finished_at = now()
        WHERE id = $1;
      `,
      values: [refreshId, contract.status_before, contract.status],
    });
  } catch (error) {
    await recordFailure(refreshId, error);
  }
}

// Who may receive the contract, saved as the city's list. With "limits" (a refresh asked for on the
// screen, for a menu or for handing out the city's contracts) and the limits in the profile, also how
// many contracts each one may have in review at once and their teams; the list is saved first, so a
// failure of the limits leaves it there.
async function readAttendants(connection, stored, { limits }) {
  await attendants.save(
    stored.city_code,
    await connection.readAttendants(stored.source_code),
  );

  if (limits && connection.writes.reviewLimits) {
    await attendants.saveLimits(
      stored.city_code,
      await connection.readReviewLimits(),
    );
  }
}

async function saveContract(refreshId, contractId, listed, timeZone) {
  const result = await database.query({
    text: SAVE_CONTRACT,
    values: [
      contractId,
      listed.development,
      listed.identifier,
      listed.clientName,
      listed.seller,
      listed.broker,
      listed.reviewer,
      listed.sentAt,
      timeZone,
      listed.status,
      listed.sourceStatus,
      refreshId,
      listed.cityName,
      listed.statusSince,
    ],
  });

  return result.rows[0];
}

async function recordFailure(refreshId, error) {
  const publicError =
    error instanceof SourceError || error instanceof ServiceError
      ? error
      : new InternalServerError({ cause: error });

  console.error(
    `[worker] contract refresh ${refreshId} failed: ${publicError.message}`,
    publicError instanceof InternalServerError ? error : "",
  );

  const { name, message, action } = publicError.toJSON();
  await database.query({
    text: "UPDATE contract_refreshes SET status = 'failed', error = $2, finished_at = now() WHERE id = $1;",
    values: [refreshId, JSON.stringify({ name, message, action })],
  });
}

// Reads one contract again right away, inside the worker, and returns how the refresh ended. A refresh
// already on its way for the contract (someone's click) is waited for first.
const ACTIVE_WAIT_MS = 120_000;

async function readNow(
  contractId,
  connection,
  { onTheirWay = false, receivers = true } = {},
) {
  const giveUpAt = Date.now() + ACTIVE_WAIT_MS;

  while (Date.now() < giveUpAt) {
    const inserted = await database.query({
      text: "INSERT INTO contract_refreshes (contract_id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING id;",
      values: [contractId],
    });

    if (inserted.rowCount === 1) {
      const { id } = inserted.rows[0];
      await run(id, { connection, onTheirWay, receivers });
      const { rows } = await database.query({
        text: "SELECT status, status_before, status_after, error FROM contract_refreshes WHERE id = $1;",
        values: [id],
      });
      return rows[0];
    }

    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }

  throw new ServiceError({
    message: "Outra atualização do contrato não terminou a tempo.",
  });
}

// A refresh the worker was running when it stopped would stay "running" forever
async function failInterrupted() {
  await database.query({
    text: "UPDATE contract_refreshes SET status = 'failed', error = $1, finished_at = now() WHERE status = 'running';",
    values: [JSON.stringify(INTERRUPTED)],
  });
}

function serialize(row) {
  return Object.fromEntries(
    Object.entries(row).map(([key, value]) => [
      key,
      value instanceof Date
        ? value.toISOString()
        : key === "source_code"
          ? Number(value)
          : value,
    ]),
  );
}

const contractRefresh = {
  request,
  findById,
  run,
  readNow,
  failInterrupted,
};

export default contractRefresh;
