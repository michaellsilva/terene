import { setTimeout as sleep } from "node:timers/promises";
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
import authorization from "#models/authorization.js";
import contractActionRules from "#models/contract-action-rules.js";
import contractRefresh from "#models/contract-refresh.js";
import contractStatus from "#models/contract-status.js";
import signature from "#models/signature.js";

// A change in the source system asked for by a person on a contract's row: approve it, or send it to be
// signed. The worker reads the contract again, checks the rules with what it read, writes once at most
// (never again on its own, not even after a failure) and reads the contract once more to see the change.
// Nothing is written without SOURCE_WRITES=on in the worker's environment.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PUBLIC_COLUMNS = `
  contract_actions.id, contracts.source_code, contract_actions.action, contract_actions.status,
  contract_actions.result, contract_actions.status_seen, contract_actions.status_before,
  contract_actions.status_after, contract_actions.signature_before, contract_actions.signature_after,
  contract_actions.error, contract_actions.created_at, contract_actions.started_at,
  contract_actions.finished_at
`;

const FROM = `
  FROM contract_actions
  JOIN contracts ON contracts.id = contract_actions.contract_id
`;

const ACTIVE = "('queued', 'running', 'waiting')";

const INTERRUPTED = {
  name: "InterruptedError",
  message: "A ação parou porque o worker foi desligado.",
  action:
    "Confira o contrato no sistema de origem e clique em Atualizar antes de pedir de novo.",
};

// The approval's wait for the signatures, and how often it reads them; shorter in the tests
function waitSettings() {
  const seconds = (name, fallback) => {
    const value = Number(process.env[name]);
    return Number.isFinite(value) && value > 0 ? value : fallback;
  };

  return {
    waitMs:
      seconds(
        "CONTRACT_ACTION_WAIT_SECONDS",
        contractActionRules.SIGNATURE_WAIT_MINUTES * 60,
      ) * 1_000,
    checkMs: seconds("CONTRACT_ACTION_CHECK_SECONDS", 60) * 1_000,
  };
}

// Creates an action and hands it to the worker. A second click on the same action while it is on its
// way gets the same one. The rules are checked here with what the screen showed, and again in the
// worker with the contract just read.
async function request(input, user) {
  const sourceCode = Number(input?.source_code);

  if (!Number.isSafeInteger(sourceCode) || sourceCode <= 0) {
    throw new ValidationError({
      message: "Informe o código do contrato em source_code.",
      action:
        'Envie, por exemplo, { "source_code": 1234, "action": "approve", "status_seen": "approved_with_pending" }.',
    });
  }

  const action = contractActionRules.find(input?.action);

  if (!action) {
    throw new ValidationError({
      message: `Informe a ação em action: ${contractActionRules.actions.map(({ id }) => id).join(" ou ")}.`,
    });
  }

  if (
    typeof input?.status_seen !== "string" ||
    contractStatus.find(input.status_seen).id !== input.status_seen
  ) {
    throw new ValidationError({
      message: "Informe em status_seen o status do contrato na tela.",
    });
  }

  const found = await database.query({
    text: `
      SELECT contracts.id, contracts.city_code, contracts.status,
        COALESCE(contract_signatures.state, 'unchecked') AS signature_state
      FROM contracts
      LEFT JOIN contract_signatures ON contract_signatures.contract_id = contracts.id
      WHERE contracts.source_code = $1;`,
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

  const contract = found.rows[0];

  for (let attempt = 1; attempt <= 3; attempt++) {
    const active = await database.query({
      text: `SELECT id, action FROM contract_actions WHERE contract_id = $1 AND status IN ${ACTIVE};`,
      values: [contract.id],
    });

    if (active.rowCount === 1) {
      if (active.rows[0].action !== action.id) {
        throw new ValidationError({
          message: "Já há outra ação em andamento neste contrato.",
          action: "Espere ela terminar.",
        });
      }

      return {
        action: await findById(active.rows[0].id, user),
        created: false,
      };
    }

    const refused = contractActionRules.refusal(action, {
      statusSeen: input.status_seen,
      status: contract.status,
      signatureState: contract.signature_state,
    });

    if (refused) {
      throw new ValidationError({
        message: refused,
        action: "Recarregue a página para ver o contrato como está agora.",
      });
    }

    const inserted = await database.query({
      text: `
        INSERT INTO contract_actions (contract_id, action, requested_by, status_seen)
        VALUES ($1, $2, $3, $4)
        ON CONFLICT DO NOTHING
        RETURNING id;`,
      values: [contract.id, action.id, user.id, input.status_seen],
    });

    if (inserted.rowCount === 1) {
      const { id } = inserted.rows[0];

      try {
        await queue.send(queue.names.contractActions, { actionId: id });
      } catch (error) {
        await recordFailure(id, error);
        throw error;
      }

      return { action: await findById(id, user), created: true };
    }
  }

  throw new ServiceError({
    message: "Não deu para pôr a ação do contrato na fila.",
  });
}

async function findById(id, user) {
  const notFound = new NotFoundError({
    message: "Ação de contrato não encontrada.",
    action: "Verifique se o id da ação está certo.",
  });

  if (!UUID.test(String(id))) {
    throw notFound;
  }

  const result = await database.query({
    text: `
      SELECT ${PUBLIC_COLUMNS} ${FROM}
      WHERE contract_actions.id = $1
        AND ($2::text[] IS NULL OR contracts.city_code = ANY($2::text[]));`,
    values: [id, authorization.visibleCities(user)],
  });

  if (result.rowCount === 0) {
    throw notFound;
  }

  return serialize(result.rows[0]);
}

// Run by the worker for each action in the queue
async function run(actionId, { signal } = {}) {
  const started = await database.query({
    text: "UPDATE contract_actions SET status = 'running', started_at = now() WHERE id = $1 AND status = 'queued' RETURNING contract_id, action, status_seen;",
    values: [actionId],
  });

  if (started.rowCount === 0) {
    return;
  }

  const { contract_id: contractId, status_seen: statusSeen } = started.rows[0];
  const action = contractActionRules.find(started.rows[0].action);

  try {
    // Off: not even a sign-in
    if (process.env.SOURCE_WRITES !== "on") {
      return await refuse(
        actionId,
        "A escrita no sistema de origem está desligada neste worker. Nada foi mudado.",
      );
    }

    const connection = await source.connect();

    if (!connection.writes[action.write]) {
      return await refuse(
        actionId,
        "O perfil do sistema de origem não tem esta ação. Nada foi mudado.",
      );
    }

    let current = await readAgain(contractId, connection);
    await database.query({
      text: "UPDATE contract_actions SET status_before = $2, signature_before = $3 WHERE id = $1;",
      values: [actionId, current.status, current.signatureState],
    });

    const refused = contractActionRules.refusal(action, {
      statusSeen,
      ...current,
    });

    if (refused) {
      return await refuse(actionId, refused);
    }

    if (action.id === "approve") {
      if (!contractActionRules.isSigned(current.signatureState)) {
        const waited = await waitForSignatures(
          actionId,
          current.contract,
          connection,
          signal,
        );

        if (!contractActionRules.isSigned(waited)) {
          return await finish(actionId, {
            result: "kept",
            status: current.status,
            signatureState: waited,
          });
        }

        // Some minutes went by: the contract is read again and checked again before the write
        current = await readAgain(contractId, connection);
        const refusedAfter =
          contractActionRules.refusal(action, { statusSeen, ...current }) ??
          (contractActionRules.isSigned(current.signatureState)
            ? null
            : "A assinatura do corretor e do comprador não se confirmou na última leitura.");

        if (refusedAfter) {
          return await refuse(actionId, refusedAfter);
        }
      }

      const failure = await writeOnce(actionId, () =>
        connection.approve(current.contract.source_code),
      );
      const after = await readAgain(contractId, connection);

      return after.status === "approved"
        ? await finish(actionId, { result: "approved", ...after })
        : await fail(
            actionId,
            failure ??
              new SourceError({
                message: `O sistema de origem respondeu que aprovou, mas o contrato aparece como ${contractStatus.find(after.status).label}.`,
                action: "Confira o contrato no sistema de origem.",
              }),
            after,
          );
    }

    const prepared = await connection.prepareSignature(
      current.contract.source_code,
    );

    if (!prepared.ready) {
      return await refuse(actionId, prepared.reason);
    }

    const failure = await writeOnce(actionId, () =>
      connection.startSignature(current.contract.source_code, prepared),
    );
    const after = await readAgain(contractId, connection);

    return !["not_sent", "unchecked", "unavailable"].includes(
      after.signatureState,
    )
      ? await finish(actionId, { result: "sent", ...after })
      : await fail(
          actionId,
          failure ??
            new SourceError({
              message:
                "O sistema de origem respondeu que mandou, mas o pedido de assinatura não aparece.",
              action:
                "Confira o contrato na tela de propostas do sistema de origem.",
            }),
          after,
        );
  } catch (error) {
    await recordFailure(actionId, signal?.aborted ? null : error);
  }
}

// Reads the contract again (list, chat, signature) and returns what the rules need
async function readAgain(contractId, connection) {
  const refreshed = await contractRefresh.readNow(contractId, connection);

  if (refreshed.status === "failed") {
    throw new SourceError({
      message: `A leitura do contrato antes ou depois da ação falhou: ${refreshed.error?.message ?? "sem motivo"}`,
      action:
        refreshed.error?.action ??
        "Confira o contrato no sistema de origem antes de pedir de novo.",
    });
  }

  const { rows } = await database.query({
    text: `
      SELECT contracts.id, contracts.source_code, contracts.city_code, contracts.status, contracts.broker,
        COALESCE(contract_signatures.state, 'unchecked') AS signature_state
      FROM contracts
      LEFT JOIN contract_signatures ON contract_signatures.contract_id = contracts.id
      WHERE contracts.id = $1;`,
    values: [contractId],
  });
  const contract = rows[0];

  return {
    contract,
    status: contract.status,
    signatureState: contract.signature_state,
  };
}

// Reads the signature again every little while, up to the wait, and returns the last state read: a
// signed one as soon as the broker and the buyer signed.
async function waitForSignatures(actionId, contract, connection, signal) {
  const { waitMs, checkMs } = waitSettings();
  const giveUpAt = Date.now() + waitMs;

  await database.query({
    text: "UPDATE contract_actions SET status = 'waiting' WHERE id = $1;",
    values: [actionId],
  });

  let state = contract.signature_state;

  while (Date.now() < giveUpAt) {
    await sleep(Math.min(checkMs, Math.max(giveUpAt - Date.now(), 0)), null, {
      signal,
    });
    await signature.checkContract(connection, contract);

    const { rows } = await database.query({
      text: "SELECT state FROM contract_signatures WHERE contract_id = $1;",
      values: [contract.id],
    });
    state = rows[0]?.state ?? state;

    if (contractActionRules.isSigned(state)) {
      await database.query({
        text: "UPDATE contract_actions SET status = 'running' WHERE id = $1;",
        values: [actionId],
      });
      break;
    }
  }

  return state;
}

// The write, once: written_at is set before it goes, and an action that has it never writes again. A
// failure is returned, for the reading after it to say whether the change went through anyway.
async function writeOnce(actionId, write) {
  const marked = await database.query({
    text: "UPDATE contract_actions SET written_at = now() WHERE id = $1 AND written_at IS NULL RETURNING id;",
    values: [actionId],
  });

  if (marked.rowCount === 0) {
    throw new ServiceError({
      message: "Esta ação já escreveu no sistema de origem uma vez.",
    });
  }

  try {
    await write();
    return null;
  } catch (error) {
    return error instanceof SourceError || error instanceof ServiceError
      ? error
      : new InternalServerError({ cause: error });
  }
}

async function finish(actionId, { result, status, signatureState }) {
  await database.query({
    text: `
      UPDATE contract_actions
      SET status = 'done', result = $2, status_after = $3, signature_after = $4, finished_at = now()
      WHERE id = $1;`,
    values: [actionId, result, status ?? null, signatureState ?? null],
  });
}

// Nothing was written: the reason is the error's message
async function refuse(actionId, message) {
  await database.query({
    text: "UPDATE contract_actions SET status = 'refused', error = $2, finished_at = now() WHERE id = $1;",
    values: [
      actionId,
      JSON.stringify({
        name: "RefusedError",
        message,
        action: "Nada foi mudado no sistema de origem.",
      }),
    ],
  });
}

// What the reading after the write saw goes in first: the failure ends the action
async function fail(actionId, error, after) {
  await database.query({
    text: "UPDATE contract_actions SET status_after = $2, signature_after = $3 WHERE id = $1;",
    values: [actionId, after.status, after.signatureState],
  });
  await recordFailure(actionId, error);
}

// A null error is the worker stopping in the middle
async function recordFailure(actionId, error) {
  const publicError =
    error === null
      ? INTERRUPTED
      : error instanceof SourceError || error instanceof ServiceError
        ? error.toJSON()
        : new InternalServerError({ cause: error }).toJSON();

  console.error(
    `[worker] contract action ${actionId} failed: ${publicError.message}`,
    error instanceof SourceError || error instanceof ServiceError || !error
      ? ""
      : error,
  );

  const { name, message, action } = publicError;
  await database.query({
    text: "UPDATE contract_actions SET status = 'failed', error = $2, finished_at = now() WHERE id = $1;",
    values: [actionId, JSON.stringify({ name, message, action })],
  });
}

// An action the worker was running when it stopped would stay on its way forever
async function failInterrupted() {
  await database.query({
    text: `UPDATE contract_actions SET status = 'failed', error = $1, finished_at = now() WHERE status IN ('running', 'waiting');`,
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

const contractAction = {
  request,
  findById,
  run,
  failInterrupted,
};

export default contractAction;
