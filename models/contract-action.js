import database from "#infra/database.js";
import {
  ForbiddenError,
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
import botReview from "#models/bot-review.js";
import contractActionRules from "#models/contract-action-rules.js";
import contractRefresh from "#models/contract-refresh.js";
import contractStatus from "#models/contract-status.js";
import distributionRules from "#models/distribution-rules.js";
import integrationStatus from "#models/integration-status.js";
import reviewRules from "#models/review-rules.js";
import review from "#models/review.js";

// A change in the source system asked for by a person from a contract's menu: direct it to an attendant
// (also one in review, taken from who has it), give it back to the queue, approve it (with or without
// its pendência), send it to the ERP, send it to be signed or cancel its signature request.
// The worker reads the contract again, checks the rules with what it read, writes once at most (never
// again on its own, not even after a failure) and reads the contract once more to see the change.
// Nothing is written without SOURCE_WRITES=on in the worker's environment, and an action asked from the
// menu takes SOURCE_MENU_WRITES=on as well: the ones of a distribution do not.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PUBLIC_COLUMNS = `
  contract_actions.id, contracts.source_code, contract_actions.action, contract_actions.status,
  contract_actions.result, contract_actions.status_seen, contract_actions.status_before,
  contract_actions.status_after, contract_actions.signature_before, contract_actions.signature_after,
  contract_actions.assignee_name, contract_actions.then_collect, contract_actions.follows_id,
  (
    SELECT next.id FROM contract_actions next
    WHERE next.follows_id = contract_actions.id
    LIMIT 1
  ) AS followed_by,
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
  message: "A ação parou porque o worker foi desligado ou parado.",
  action:
    "Confira o contrato no sistema de origem e clique em Atualizar antes de pedir de novo.",
};

// What the person confirms besides the action itself, when the request comes without it
const UNCONFIRMED = {
  holder:
    "O contrato está em conferência com outra pessoa: confirme que é para tirar dela.",
  undone:
    "A integração deste contrato com o ERP foi desfeita: confirme que é para integrar de novo.",
};

// What a contract's menu needs, from what the worker last read: its status, its signature and its chat
// whatever the status; for one awaiting review or in review, who may receive it and who has it (to an
// account that sees the attendants); for an approved one, where it stands with the ERP; and which
// changes the worker that read it may write. The page builds the menu with contractActionRules.menu.
async function menuOf(input, user) {
  const sourceCode = Number(input?.source_code);

  if (!Number.isSafeInteger(sourceCode) || sourceCode <= 0) {
    throw new ValidationError({
      message: "Informe o código do contrato em source_code.",
      action: "Envie, por exemplo, ?source_code=1234.",
    });
  }

  const { rows } = await database.query({
    text: `
      SELECT contracts.id, contracts.source_code, contracts.city_code, contracts.status,
        contracts.refreshed_at, contracts.reviewer, contracts.status_since,
        contract_integrations.state AS integration_state,
        contract_integrations.checked_at AS integration_checked_at,
        (
          SELECT contract_refreshes.writes FROM contract_refreshes
          WHERE contract_refreshes.contract_id = contracts.id AND contract_refreshes.status = 'done'
          ORDER BY contract_refreshes.finished_at DESC
          LIMIT 1
        ) AS writes,
        contract_signatures.state AS signature_state,
        contract_signatures.checked_at AS signature_checked_at,
        contract_pendencies.items AS pendency_items, contract_pendencies.automatic AS pendency_automatic,
        contract_pendencies.last_message AS pendency_last_message,
        contract_pendencies.read_at AS pendency_read_at, contract_pendencies.error AS pendency_error,
        contract_pendencies.checked_at AS pendency_checked_at,
        active.id AS active_id
      FROM contracts
      LEFT JOIN contract_signatures ON contract_signatures.contract_id = contracts.id
      LEFT JOIN contract_pendencies ON contract_pendencies.contract_id = contracts.id
      LEFT JOIN contract_integrations ON contract_integrations.contract_id = contracts.id
      LEFT JOIN contract_actions active
        ON active.contract_id = contracts.id AND active.status IN ${ACTIVE}
      WHERE contracts.source_code = $1;`,
    values: [sourceCode],
  });

  if (rows.length === 0 || !authorization.canSeeCity(user, rows[0].city_code)) {
    throw notFoundContract();
  }

  const row = rows[0];
  const seesReviewers = authorization.canSeeReviewers(user);
  const seesAttendants =
    seesReviewers &&
    contractActionRules.find("assign").statuses.includes(row.status);
  // The review bot's opinion of a contract on its way, for whoever sees the bot's page while its
  // opinions are measured against the reviewers
  const seesBot =
    reviewRules.statuses.includes(row.status) &&
    authorization.can(user, "read:audit");

  return {
    source_code: Number(row.source_code),
    status: row.status,
    refreshed_at: row.refreshed_at?.toISOString() ?? null,
    signature: {
      state: row.signature_state ?? "unchecked",
      checked_at: row.signature_checked_at?.toISOString() ?? null,
    },
    pendency:
      row.pendency_items === null && row.pendency_error === null
        ? null
        : {
            items: row.pendency_items,
            automatic: row.pendency_automatic,
            last_message: row.pendency_last_message,
            read_at: row.pendency_read_at?.toISOString() ?? null,
            error: row.pendency_error,
            checked_at: row.pendency_checked_at?.toISOString() ?? null,
          },
    attendants: seesAttendants ? await attendants.ofCity(row.city_code) : null,
    // Who has a contract in review, by the name alone
    reviewer: seesReviewers && row.status === "in_review" ? row.reviewer : null,
    integration: contractStatus.find(row.status).withIntegration
      ? {
          state: integrationOf(row),
          checked_at: row.integration_checked_at?.toISOString() ?? null,
        }
      : null,
    // Null: no worker read the contract on its own since it tells what it may write
    writes: row.writes,
    bot: seesBot
      ? {
          opinion: await review.ofContract(row.id),
          check: await botReview.latestOf(row.id),
        }
      : null,
    // An action on its way on the contract: the menu waits for it
    active_action: row.active_id ? await findById(row.active_id, user) : null,
  };
}

// Where the contract stands with the ERP, from what the worker last saved of it
function integrationOf(row) {
  return integrationStatus.stateOf({
    state: row.integration_state,
    checkedAt: row.integration_checked_at,
    approvedAt: row.status_since,
  });
}

function notFoundContract() {
  return new NotFoundError({
    message: "Contrato não encontrado.",
    action: "Confira o código: o contrato precisa ter aparecido numa leitura.",
  });
}

// Creates an action and hands it to the worker. A second click on the same action while it is on its
// way gets the same one. The rules are checked here with what the screen showed, and again in the
// worker with the contract just read. distributionId: the distribution the action is a part of
// (models/distribution.js), never taken from what the person sends.
async function request(input, user, { distributionId = null } = {}) {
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
      SELECT contracts.id, contracts.city_code, contracts.status, contracts.reviewer,
        contracts.reviewer_code, contracts.status_since,
        COALESCE(contract_signatures.state, 'unchecked') AS signature_state,
        contract_signatures.request_code,
        contract_integrations.state AS integration_state,
        contract_integrations.checked_at AS integration_checked_at
      FROM contracts
      LEFT JOIN contract_signatures ON contract_signatures.contract_id = contracts.id
      LEFT JOIN contract_integrations ON contract_integrations.contract_id = contracts.id
      WHERE contracts.source_code = $1;`,
    values: [sourceCode],
  });

  if (
    found.rowCount === 0 ||
    !authorization.canSeeCity(user, found.rows[0].city_code)
  ) {
    throw notFoundContract();
  }

  const contract = found.rows[0];
  const integrationState = integrationOf(contract);

  if (action.holder && !authorization.canSeeReviewers(user)) {
    throw new ForbiddenError({
      message: `Sua conta não vê os atendentes, então não pode ${action.id === "assign" ? "direcionar um atendimento" : "devolver um atendimento para a fila"}.`,
      action: 'Peça a um administrador a permissão "Vê atendentes".',
    });
  }

  const assignee =
    action.id === "assign"
      ? await chosenAttendant(input?.assignee, contract)
      : null;
  // A contract in review: who has it, and what the action is refused for if that changes
  const held = action.holder && contract.status === "in_review";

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
      integrationState,
    });

    if (refused) {
      throw new ValidationError({
        message: refused,
        action: "Recarregue a página para ver o contrato como está agora.",
      });
    }

    assertAsked(action, input, { contract, assignee, integrationState });

    const inserted = await database.query({
      text: `
        INSERT INTO contract_actions (
          contract_id, action, requested_by, status_seen, assignee_code, assignee_name,
          then_collect, request_code, distribution_id, reviewer_seen, reviewer_seen_code,
          integration_seen
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
        ON CONFLICT DO NOTHING
        RETURNING id;`,
      values: [
        contract.id,
        action.id,
        user.id,
        input.status_seen,
        assignee?.code ?? null,
        assignee?.name ?? null,
        action.id === "approve_with_pending" && input?.then_collect === true,
        // The request the person saw: a cancellation is refused if another took its place
        action.id === "cancel_signature" ? contract.request_code : null,
        distributionId,
        held ? contract.reviewer : null,
        held ? contract.reviewer_code : null,
        action.integrations ? integrationState : null,
      ],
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

// What the rules cannot tell without the request itself. Of a contract in review: the screen showed it
// with who has it now (reviewer_seen, the name), and the person chosen is someone else. And what the
// action asks to be confirmed besides itself came confirmed.
function assertAsked(action, input, { contract, assignee, integrationState }) {
  if (action.holder && contract.status === "in_review") {
    const holder = { code: contract.reviewer_code, name: contract.reviewer };
    const seen =
      typeof input?.reviewer_seen === "string" ? input.reviewer_seen : null;

    if (
      !contractActionRules.sameHolder({ name: seen }, { name: holder.name })
    ) {
      throw new ValidationError({
        message: contractActionRules.holderChanged,
        action: "Recarregue a página para ver o contrato como está agora.",
      });
    }

    if (assignee && contractActionRules.sameHolder(assignee, holder)) {
      throw new ValidationError({
        message: "O contrato já está com a pessoa escolhida.",
        action: "Escolha outra pessoa, ou deixe o contrato como está.",
      });
    }
  }

  const confirm = contractActionRules.confirmation(action, {
    status: contract.status,
    integrationState,
  });

  if (confirm && input?.confirmed !== true) {
    throw new ValidationError({
      message: UNCONFIRMED[confirm],
      action: 'Marque a confirmação na tela, ou envie "confirmed": true.',
    });
  }
}

// The attendant chosen for "Direcionar atendimento", from the city's list the menu showed
async function chosenAttendant(value, contract) {
  const code = Number(value);

  if (!Number.isSafeInteger(code) || code <= 0) {
    throw new ValidationError({
      message: "Informe em assignee o código do assistente escolhido.",
    });
  }

  const listed = await attendants.ofCity(contract.city_code);
  const person = listed?.people.find((item) => item.code === code);

  if (!person) {
    throw new ValidationError({
      message:
        "O assistente escolhido não está na lista do grupo de conferência da cidade.",
      action: "Feche o menu e abra de novo para ler a lista.",
    });
  }

  return person;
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
    text: `
      UPDATE contract_actions SET status = 'running', started_at = now()
      WHERE id = $1 AND status = 'queued'
      RETURNING contract_id, action, status_seen, assignee_code, then_collect, request_code,
        requested_by, distribution_id, reviewer_seen, reviewer_seen_code, integration_seen;`,
    values: [actionId],
  });

  if (started.rowCount === 0) {
    return;
  }

  const asked = started.rows[0];
  const action = contractActionRules.find(asked.action);

  try {
    // Off: not even a sign-in
    if (process.env.SOURCE_WRITES !== "on") {
      return await refuse(
        actionId,
        "A escrita no sistema de origem está desligada neste worker. Nada foi mudado.",
      );
    }

    // The menu has a switch of its own: one click changes any contract, with no second look
    if (!asked.distribution_id && process.env.SOURCE_MENU_WRITES !== "on") {
      return await refuse(
        actionId,
        "As ações do menu do contrato estão desligadas neste worker. Nada foi mudado.",
      );
    }

    const connection = await source.connect();

    if (!connection.writes[action.write]) {
      return await refuse(
        actionId,
        "O perfil do sistema de origem não tem esta ação. Nada foi mudado.",
      );
    }

    const current = await readAgain(asked.contract_id, connection);
    await database.query({
      text: "UPDATE contract_actions SET status_before = $2, signature_before = $3 WHERE id = $1;",
      values: [actionId, current.status, current.signatureState],
    });

    const refused = contractActionRules.refusal(action, {
      statusSeen: asked.status_seen,
      status: current.status,
      signatureState: current.signatureState,
      integrationState: current.integrationState,
      integrationSeen: asked.integration_seen ?? "unchecked",
    });

    if (refused) {
      return await refuse(actionId, refused);
    }

    // A contract in review is taken only from who the person saw with it
    if (
      action.holder &&
      current.status === "in_review" &&
      !contractActionRules.sameHolder(
        { code: asked.reviewer_seen_code, name: asked.reviewer_seen },
        current.holder,
      )
    ) {
      return await refuse(actionId, contractActionRules.holderChanged);
    }

    if (signal?.aborted) {
      throw signal.reason;
    }

    const steps = {
      assign: assignTo,
      release: releaseIt,
      integrate: integrateIt,
      approve: approveIt,
      approve_with_pending: approveWithPending,
      collect_signature: collectSignature,
      cancel_signature: cancelSignature,
    };

    await steps[action.id]({ actionId, asked, current, connection });
  } catch (error) {
    await recordFailure(actionId, signal?.aborted ? null : error);
  }
}

// Each action's write and the reading after it, which says whether it went through

async function assignTo({ actionId, asked, current, connection }) {
  // The list was read again with the contract: the person chosen must still be in it
  const listed = await attendants.ofCity(current.contract.city_code, {
    limits: true,
  });
  const person = listed?.people.find(
    (item) => item.code === Number(asked.assignee_code),
  );

  // The list of a contract in review may be refused without failing the reading: an older one is not
  // good enough to write by
  if (listed && new Date(listed.read_at) < current.readFrom) {
    return await refuse(
      actionId,
      "A lista de quem pode receber o contrato não pôde ser lida agora.",
    );
  }

  if (!person) {
    return await refuse(
      actionId,
      "O assistente escolhido não está mais na lista do grupo de conferência da cidade.",
    );
  }

  if (
    current.status === "in_review" &&
    contractActionRules.sameHolder(person, current.holder)
  ) {
    return await refuse(actionId, "O contrato já está com a pessoa escolhida.");
  }

  // A contract of a distribution goes only to who may receive from one as things are now: someone who
  // went offline or was marked as not reviewing since the split gets nothing more. A contract directed by
  // name has no such rule.
  const unfit = asked.distribution_id ? distributionRules.whyNot(person) : null;

  if (unfit) {
    return await refuse(actionId, unfit);
  }

  const failure = await writeOnce(actionId, () =>
    connection.assign(current.contract.source_code, person.code),
  );
  // Whether it went through shows in the contract: the list of who may receive it is not read again
  const after = await readAgain(asked.contract_id, connection, {
    receivers: false,
  });

  return wentTo(person, current, after)
    ? await finish(actionId, { result: "assigned", ...after })
    : await fail(
        actionId,
        failure ??
          (after.status === "in_review"
            ? new SourceError({
                message:
                  "O sistema de origem respondeu que direcionou o atendimento, mas o contrato continua com quem estava.",
                action: "Confira o contrato no sistema de origem.",
              })
            : unconfirmed("direcionou o atendimento", after)),
        after,
      );
}

// Whether the contract shows with the person it was given to. Without the attendant's code in the
// list, a contract that awaited review went when it is in review, and one in review when it changed hands.
function wentTo(person, before, after) {
  if (after.status !== "in_review") {
    return false;
  }

  if (
    after.holder?.code !== null &&
    after.holder?.code !== undefined &&
    before.status === "in_review"
  ) {
    return contractActionRules.sameHolder(person, after.holder);
  }

  return (
    before.status === "awaiting" ||
    !contractActionRules.sameHolder(before.holder, after.holder)
  );
}

// "Devolver para a fila": the contract shows awaiting review, with no one, after it
async function releaseIt({ actionId, asked, current, connection }) {
  const failure = await writeOnce(actionId, () =>
    connection.release(current.contract.source_code),
  );
  const after = await readAgain(asked.contract_id, connection, {
    receivers: false,
  });

  if (after.status === "awaiting" && after.holder === null) {
    return await finish(actionId, { result: "released", ...after });
  }

  return await fail(
    actionId,
    failure ??
      (after.status === "awaiting"
        ? new SourceError({
            message:
              "O sistema de origem respondeu que devolveu para a fila, mas o contrato ainda aparece com um atendente.",
            action: "Confira o contrato no sistema de origem.",
          })
        : unconfirmed("devolveu para a fila", after)),
    after,
  );
}

// "Integrar com o ERP": the send may take minutes, and a contract that was there from an earlier send
// only has its link made, which is as good. Whether it went shows in the list of signature requests.
async function integrateIt({ actionId, asked, current, connection }) {
  let answer = null;
  const failure = await writeOnce(actionId, async () => {
    answer = await connection.integrate(current.contract.source_code);
  });
  const after = await readAgain(asked.contract_id, connection);

  if (after.integrationState === "integrated") {
    return await finish(actionId, {
      result: answer?.existed ? "already_integrated" : "integrated",
      ...after,
    });
  }

  // No answer in time is not a refusal: the ERP may still be at it
  const unanswered = failure instanceof ServiceError;

  return await fail(
    actionId,
    unanswered || !failure
      ? new SourceError({
          message: unanswered
            ? "O sistema de origem não respondeu à integração a tempo, e o contrato ainda aparece sem ela."
            : "O sistema de origem respondeu que integrou, mas o contrato ainda aparece sem integração.",
          action:
            "A integração pode ter sido feita mesmo assim: clique em Atualizar daqui a alguns minutos, antes de pedir de novo.",
        })
      : failure,
    after,
  );
}

async function approveIt({ actionId, asked, current, connection }) {
  const failure = await writeOnce(actionId, () =>
    connection.approve(current.contract.source_code),
  );
  const after = await readAgain(asked.contract_id, connection);

  return after.status === "approved"
    ? await finish(actionId, { result: "approved", ...after })
    : await fail(actionId, failure ?? unconfirmed("aprovou", after), after);
}

async function approveWithPending({ actionId, asked, current, connection }) {
  const failure = await writeOnce(actionId, () =>
    connection.approveWithPending(current.contract.source_code),
  );
  const after = await readAgain(asked.contract_id, connection);

  if (after.status !== "approved_with_pending") {
    return await fail(
      actionId,
      failure ?? unconfirmed("aprovou com pendência", after),
      after,
    );
  }

  await finish(actionId, { result: "approved_with_pending", ...after });

  // "Depois, mandar para assinatura": an action of its own, with its own reading and its one write
  if (asked.then_collect) {
    await follow(actionId, asked, "collect_signature", after.status);
  }
}

async function collectSignature({ actionId, asked, current, connection }) {
  const prepared = await connection.prepareSignature(
    current.contract.source_code,
  );

  if (!prepared.ready) {
    return await refuse(actionId, prepared.reason);
  }

  const failure = await writeOnce(actionId, () =>
    connection.startSignature(current.contract.source_code, prepared),
  );
  const after = await readAgain(asked.contract_id, connection);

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
}

async function cancelSignature({ actionId, asked, current, connection }) {
  const requestCode = current.contract.request_code;

  if (
    requestCode === null ||
    Number(requestCode) !== Number(asked.request_code)
  ) {
    return await refuse(
      actionId,
      "O pedido de assinatura mudou desde que a tela foi aberta.",
    );
  }

  const failure = await writeOnce(actionId, () =>
    connection.cancelSignature(requestCode),
  );
  const after = await readAgain(asked.contract_id, connection);

  return Number(after.contract.request_code) !== Number(requestCode)
    ? await finish(actionId, { result: "cancelled", ...after })
    : await fail(
        actionId,
        failure ??
          new SourceError({
            message:
              "O sistema de origem respondeu que cancelou, mas o pedido de assinatura continua lá.",
            action:
              "Confira o pedido na tela de propostas do sistema de origem.",
          }),
        after,
      );
}

function unconfirmed(what, after) {
  return new SourceError({
    message: `O sistema de origem respondeu que ${what}, mas o contrato aparece como ${contractStatus.find(after.status).label}.`,
    action: "Confira o contrato no sistema de origem.",
  });
}

// The next action of a chain, by the same person, once the one before is done
async function follow(actionId, asked, next, statusSeen) {
  const inserted = await database.query({
    text: `
      INSERT INTO contract_actions (contract_id, action, requested_by, status_seen, follows_id)
      VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT DO NOTHING
      RETURNING id;`,
    values: [asked.contract_id, next, asked.requested_by, statusSeen, actionId],
  });

  if (inserted.rowCount === 1) {
    await queue.send(queue.names.contractActions, {
      actionId: inserted.rows[0].id,
    });
  }
}

// Reads the contract again (list, chat, signature, whatever its status) and returns what the rules need:
// its status, its signature, who has it (holder: { code, name }, or null), where it stands with the ERP
// as this very reading saw it ("unchecked" when it did not) and when the reading began (readFrom).
// receivers: false leaves out the list of who may receive a contract awaiting review or in review.
async function readAgain(contractId, connection, { receivers = true } = {}) {
  const refreshed = await contractRefresh.readNow(contractId, connection, {
    onTheirWay: true,
    receivers,
    held: true,
  });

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
        contracts.reviewer, contracts.reviewer_code,
        COALESCE(contract_signatures.state, 'unchecked') AS signature_state,
        contract_signatures.request_code,
        CASE WHEN contract_integrations.checked_at >= $2 THEN contract_integrations.state END
          AS integration_state
      FROM contracts
      LEFT JOIN contract_signatures ON contract_signatures.contract_id = contracts.id
      LEFT JOIN contract_integrations ON contract_integrations.contract_id = contracts.id
      WHERE contracts.id = $1;`,
    values: [contractId, refreshed.started_at],
  });
  const contract = rows[0];

  return {
    contract,
    status: contract.status,
    signatureState: contract.signature_state,
    holder:
      contract.reviewer === null && contract.reviewer_code === null
        ? null
        : { code: contract.reviewer_code, name: contract.reviewer },
    integrationState: contract.integration_state ?? "unchecked",
    readFrom: refreshed.started_at,
  };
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
  menuOf,
  request,
  findById,
  run,
  failInterrupted,
};

export default contractAction;
