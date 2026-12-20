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
import botAttendanceRules from "#models/bot-attendance-rules.js";
import botReview from "#models/bot-review.js";
import contract from "#models/contract.js";
import contractActionRules from "#models/contract-action-rules.js";
import contractRefresh from "#models/contract-refresh.js";
import contractStatus from "#models/contract-status.js";
import reviewRules from "#models/review-rules.js";
import review from "#models/review.js";

// The review bot attending a contract by itself, as a reviewer does: it takes a contract awaiting
// review for the robot's account, tells the broker in the chat, sends the contract to the ERP where
// that is the reviewer's job, checks it, sends it to be signed when nothing is left to fix and approves
// it once the broker and the buyer have signed. One contract at a time. Every step that changes the
// source system waits for a person's go-ahead on the bot's page, writes once at most and is confirmed by
// reading the contract again; nothing is written without SOURCE_WRITES=on in the worker's environment.
// While it waits for the signatures the bot does not read the contract's chat again and again: it reads
// the notification center of the robot's account, one request for every contract, and looks at the
// contract only when a notice of it comes or the time is up.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MESSAGE_MAX_LENGTH = 1000;
const RECENT_LIMIT = 20;
// The sign-in of the steps of one attendance is kept this long between two of them
const CONNECTION_IDLE_MS = 10 * 60_000;

const INTERRUPTED = {
  name: "InterruptedError",
  message: "O passo parou porque o worker foi desligado ou parado.",
  action: "Confira o contrato no sistema de origem antes de pedir de novo.",
};

const LATEST_READING =
  "SELECT id FROM readings WHERE status = 'done' ORDER BY finished_at DESC LIMIT 1;";

// With each attendance goes what the team needs to find the contract (block and lot, broker and
// attendant), never the client
const COLUMNS = `
  bot_attendances.id, bot_attendances.status, bot_attendances.user_id, bot_attendances.integrated,
  bot_attendances.integrates, bot_attendances.verdict, bot_attendances.reasons,
  bot_attendances.noticed_at, bot_attendances.notices, bot_attendances.error,
  bot_attendances.created_at, bot_attendances.finished_at,
  contracts.id AS contract_id, contracts.source_code, contracts.city_code, contracts.city_name,
  contracts.development, contracts.identifier, contracts.broker, contracts.reviewer,
  contracts.status AS contract_status,
  COALESCE(contract_signatures.state, 'unchecked') AS signature_state,
  contract_pendencies.last_message
`;
const FROM = `
  FROM bot_attendances
  JOIN contracts ON contracts.id = bot_attendances.contract_id
  LEFT JOIN contract_signatures ON contract_signatures.contract_id = contracts.id
  LEFT JOIN contract_pendencies ON contract_pendencies.contract_id = contracts.id
`;
const STEP_COLUMNS = `
  id, attendance_id, kind, status, text, result, error, due_at, written_at, created_at, started_at,
  finished_at
`;

// How long the broker and the buyer have to sign, counted from when the contract was sent to them
function signatureWaitMs() {
  const minutes = Number(process.env.BOT_SIGNATURE_WAIT_MINUTES);
  return (Number.isFinite(minutes) && minutes > 0 ? minutes : 10) * 60_000;
}

// How often the notification center is read while the bot waits
function bellMs() {
  const seconds = Number(process.env.BOT_BELL_SECONDS);
  return (Number.isFinite(seconds) && seconds > 0 ? seconds : 60) * 1_000;
}

// For how long after the time is up a notice still makes the bot look at the signatures by itself
function lateListenMs() {
  const minutes = Number(process.env.BOT_LATE_LISTEN_MINUTES);
  return (Number.isFinite(minutes) && minutes >= 0 ? minutes : 120) * 60_000;
}

// The cities where the contract reaches the review already sent to the ERP by someone else (the sales
// stand, during a launch): there the bot never sends it
function noIntegrationCities() {
  return new Set(
    (process.env.BOT_NO_INTEGRATION_CITIES ?? "")
      .split(",")
      .map((code) => code.trim())
      .filter(Boolean),
  );
}

// Asks the bot to take a contract awaiting review: { source_code: 1234 }, a contract of the latest
// reading. A contract of a city the user does not see is not found, as if it were not there.
async function request(input, user) {
  const sourceCode = Number(input?.source_code);

  if (!Number.isSafeInteger(sourceCode) || sourceCode <= 0) {
    throw new ValidationError({
      message: "Informe o código do contrato em source_code.",
      action: 'Envie, por exemplo, { "source_code": 1234 }.',
    });
  }

  const reading = (await database.query(LATEST_READING)).rows[0];
  const found = reading
    ? (
        await database.query({
          text: "SELECT id, city_code, status FROM contracts WHERE last_reading_id = $1 AND source_code = $2;",
          values: [reading.id, sourceCode],
        })
      ).rows[0]
    : null;

  if (!found || !authorization.canSeeCity(user, found.city_code)) {
    throw new NotFoundError({
      message: "Contrato não encontrado.",
      action: "Verifique se o código do contrato está certo.",
    });
  }

  if (found.status !== "awaiting") {
    throw new ValidationError({
      message: `O bot só assume um contrato Aguardando conferência, e este está ${contractStatus.find(found.status).label}.`,
      action: "Recarregue a página para ver os contratos como estão agora.",
    });
  }

  // The attendance and its first step together: an attendance never stays without a step
  const inserted = await database.query({
    text: `
      WITH attendance AS (
        INSERT INTO bot_attendances (contract_id, user_id)
        VALUES ($1, $2)
        ON CONFLICT DO NOTHING
        RETURNING id
      )
      INSERT INTO bot_attendance_steps (attendance_id, kind, status, decided_by, decided_at)
      SELECT id, 'take', 'queued', $2, now() FROM attendance
      RETURNING attendance_id;`,
    values: [found.id, user.id],
  });

  if (inserted.rowCount === 0) {
    const open = await findOpen();

    // A second click on the same contract finds the first one
    if (open && open.contract_id === found.id) {
      return { attendance: await serialize(open, user), created: false };
    }

    throw new ValidationError({
      message: "O bot já está com um contrato.",
      action:
        "Ele atende um contrato de cada vez: termine ou pare o atendimento em andamento.",
    });
  }

  const id = inserted.rows[0].attendance_id;

  try {
    await wake();
  } catch (error) {
    await close(id, "failed", publicError(error));
    throw error;
  }

  return { attendance: await findById(id, user), created: true };
}

// What the page of the bot's attendance shows: the one on its way, or null, whether the bot is busy
// with a contract of a city the user does not see, and the latest ones that ended
async function overview(user) {
  const { rows } = await database.query({
    text: `
      SELECT ${COLUMNS} ${FROM}
      WHERE ($1::text[] IS NULL OR contracts.city_code = ANY($1::text[]))
        AND (bot_attendances.status = 'open' OR bot_attendances.id IN (
          SELECT id FROM bot_attendances WHERE status <> 'open' ORDER BY created_at DESC LIMIT $2
        ))
      ORDER BY bot_attendances.created_at DESC;`,
    values: [authorization.visibleCities(user), RECENT_LIMIT],
  });
  const open = rows.find((row) => row.status === "open") ?? null;
  const busy =
    open === null &&
    (
      await database.query(
        "SELECT EXISTS (SELECT 1 FROM bot_attendances WHERE status = 'open') AS busy;",
      )
    ).rows[0].busy;

  return {
    open: open && (await serialize(open, user)),
    busy_elsewhere: busy,
    recent: await Promise.all(
      rows
        .filter((row) => row.status !== "open")
        .map((row) => serialize(row, user)),
    ),
  };
}

async function findById(id, user) {
  const notFound = new NotFoundError({
    message: "Atendimento do bot não encontrado.",
    action: "Verifique se o id do atendimento está certo.",
  });

  if (!UUID.test(String(id))) {
    throw notFound;
  }

  const { rows } = await database.query({
    text: `
      SELECT ${COLUMNS} ${FROM}
      WHERE bot_attendances.id = $1
        AND ($2::text[] IS NULL OR contracts.city_code = ANY($2::text[]));`,
    values: [id, authorization.visibleCities(user)],
  });

  if (rows.length === 0) {
    throw notFound;
  }

  return serialize(rows[0], user);
}

// What a person decides on an open attendance: { decision: "go", step_id, text } lets the step that
// waits go ahead (with the message as they left it); "skip" leaves it out; "review" checks the contract
// again; "look" looks at the signatures again after the time was up; "release" gives the contract back
// to the queue; "stop" ends the attendance and leaves the contract as it is, once the step on its way
// ends.
async function decide(id, input, user) {
  const before = await findById(id, user);

  if (before.status !== "open") {
    throw new ValidationError({
      message: "Este atendimento já terminou.",
      action: "Recarregue a página.",
    });
  }

  const decision = botAttendanceRules.decisions.find(
    (item) => item.id === input?.decision,
  );

  if (!decision) {
    throw new ValidationError({
      message: `Informe a decisão em decision: ${botAttendanceRules.decisions.map((item) => item.id).join(", ")}.`,
    });
  }

  if (!before.options.includes(decision.id)) {
    throw new ValidationError({
      message: `"${decision.label}" não vale para o atendimento como está agora.`,
      action: "Recarregue a página para ver em que passo o bot está.",
    });
  }

  const stale = new ValidationError({
    message: "O passo mudou desde que a tela foi aberta.",
    action: "Recarregue a página para ver em que passo o bot está.",
  });
  const waiting = before.steps.at(-1);

  switch (decision.id) {
    case "go": {
      if (input?.step_id !== waiting.id) {
        throw stale;
      }

      const text = botAttendanceRules.find(waiting.kind).message
        ? messageOf(input?.text ?? waiting.text)
        : null;
      const moved = await database.query({
        text: `
          UPDATE bot_attendance_steps
          SET status = 'queued', text = $2, decided_by = $3, decided_at = now()
          WHERE id = $1 AND status = 'waiting';`,
        values: [waiting.id, text, user.id],
      });

      if (moved.rowCount === 0) {
        throw stale;
      }

      await wake();
      break;
    }

    case "skip": {
      if (input?.step_id !== waiting.id) {
        throw stale;
      }

      const moved = await database.query({
        text: `
          UPDATE bot_attendance_steps
          SET status = 'skipped', decided_by = $2, decided_at = now(), finished_at = now()
          WHERE id = $1 AND status = 'waiting';`,
        values: [waiting.id, user.id],
      });

      if (moved.rowCount === 0) {
        throw stale;
      }

      // The step after it may be one the bot does by itself
      if (await advance(id)) {
        await wake();
      }

      break;
    }

    case "review":
    case "look":
      if (
        !(await addStep(
          id,
          decision.id === "review" ? "review" : "wait_signatures",
          { userId: user.id, dueNow: true },
        ))
      ) {
        throw stale;
      }

      await wake();
      break;

    case "release":
      await leaveOut(id, user.id);

      if (!(await addStep(id, "release", { userId: user.id }))) {
        throw stale;
      }

      await wake();
      break;

    case "stop":
      await leaveOut(id, user.id);
      await close(id, "stopped");
      break;
  }

  return findById(id, user);
}

// The message of a step, as it goes to the chat
function messageOf(value) {
  const text = typeof value === "string" ? value.trim() : "";

  if (text === "" || text.length > MESSAGE_MAX_LENGTH) {
    throw new ValidationError({
      message: `A mensagem do chat precisa ter de 1 a ${MESSAGE_MAX_LENGTH} caracteres.`,
    });
  }

  return text;
}

// When a person stops the bot or gives the contract back, the step that waits for the go-ahead or for
// its turn, and the wait for the signatures, are left out. A step being done ends first.
async function leaveOut(attendanceId, userId) {
  await database.query({
    text: `
      UPDATE bot_attendance_steps
      SET status = 'skipped', decided_by = $2, decided_at = now(), finished_at = now()
      WHERE attendance_id = $1
        AND (status IN ('waiting', 'queued') OR (status = 'running' AND kind = 'wait_signatures'));`,
    values: [attendanceId, userId],
  });
}

// Wakes the worker: the rows are the work, the job only says there is some
async function wake() {
  await queue.send(queue.names.botAttendances, {});
}

// Whether the worker has something to do by itself: a step with its go-ahead, or signatures to wait
// for (also for a while after the time was up, to see them if they come). The worker asks this at every
// beat of the bell.
async function hasWork() {
  const { rows } = await database.query({
    text: `
      SELECT EXISTS (
        SELECT 1
        FROM bot_attendances
        JOIN LATERAL (
          SELECT kind, status, finished_at FROM bot_attendance_steps
          WHERE attendance_id = bot_attendances.id
          ORDER BY position DESC
          LIMIT 1
        ) last ON true
        WHERE bot_attendances.status = 'open'
          AND (
            last.status = 'queued'
            OR (last.kind = 'wait_signatures' AND last.status = 'running')
            OR (
              last.kind = 'wait_signatures' AND last.status = 'late'
              AND last.finished_at > now() - make_interval(secs => $1::double precision)
            )
          )
      ) AS work;`,
    values: [lateListenMs() / 1_000],
  });

  return rows[0].work;
}

// Run by the worker when a job wakes it: goes on with the open attendance until it waits for a person
// or for the signatures. documents and vision are infra/documents.js and infra/vision.js, which only
// the worker loads.
async function work({ signal, documents = null, vision = null } = {}) {
  const tools = { documents, vision, reader: null, looker: null, open: false };

  try {
    while (!signal?.aborted) {
      const attendance = await findOpen();

      if (!attendance) {
        return;
      }

      const step = await lastStep(attendance.id);

      if (step?.status === "queued") {
        await runStep(attendance, step, { signal, tools });
        continue;
      }

      if (
        step?.kind === "wait_signatures" &&
        ["running", "late"].includes(step.status)
      ) {
        if (await watchSignatures(attendance, step)) {
          continue;
        }

        return;
      }

      // A step that ended without the next one, as when the worker stopped in between: the next one
      // now, and on with it when it is one the bot does by itself
      if (
        step &&
        !botAttendanceRules.isActive(step.status) &&
        (await advance(attendance.id))
      ) {
        continue;
      }

      return;
    }
  } finally {
    await tools.reader?.close();
    tools.looker?.close();
  }
}

// One sign-in for the steps of an attendance, which come seconds or minutes apart
let kept = null;

async function connect() {
  if (kept && Date.now() - kept.usedAt < CONNECTION_IDLE_MS) {
    kept.usedAt = Date.now();
    return kept.connection;
  }

  kept = null;
  const connection = await source.connect();
  kept = { connection, usedAt: Date.now() };

  return connection;
}

const RUN = {
  take,
  announce: sendMessage,
  integrate,
  review: checkContract,
  collect,
  notify_sent: sendMessage,
  approve,
  notify_approved: sendMessage,
  release,
};

async function runStep(attendance, step, { signal, tools }) {
  const claimed = await database.query({
    text: "UPDATE bot_attendance_steps SET status = 'running', started_at = now() WHERE id = $1 AND status = 'queued';",
    values: [step.id],
  });

  if (claimed.rowCount === 0) {
    return;
  }

  const { write } = botAttendanceRules.find(step.kind);

  try {
    // Off: not even a sign-in
    if (write && process.env.SOURCE_WRITES !== "on") {
      await refuse(
        step,
        "A escrita no sistema de origem está desligada neste worker. Nada foi mudado.",
      );
    } else {
      const connection = await connect();

      if (write && !connection.writes[write]) {
        await refuse(
          step,
          "O perfil do sistema de origem não tem este passo. Nada foi mudado.",
        );
      } else {
        await RUN[step.kind]({ attendance, step, connection, signal, tools });
      }
    }
  } catch (error) {
    await fail(step, signal?.aborted ? INTERRUPTED : error);
  }

  await advance(attendance.id);
}

// Each step: what it reads before, its one write and the reading after it, which says whether the
// change went through

async function take({ attendance, step, connection }) {
  const current = await readAgain(attendance.contract_id, connection);

  if (current.status !== "awaiting") {
    return await refuse(
      step,
      `O contrato não está mais Aguardando conferência: está ${contractStatus.find(current.status).label}. Nada foi mudado.`,
    );
  }

  const failure = await writeOnce(step, () =>
    connection.take(attendance.source_code),
  );
  const after = await readAgain(attendance.contract_id, connection);

  if (after.status === "awaiting") {
    return await fail(
      step,
      failure ?? unconfirmed("assumiu o contrato", after),
      after,
    );
  }

  // Out of the queue without the source's yes: it may be with the bot or with someone who took it at
  // the same moment
  if (failure) {
    return await fail(
      step,
      new SourceError({
        message: `O contrato saiu da fila, mas o sistema de origem não confirmou que ficou com o bot (${failure.message})`,
        action: "Confira no sistema de origem quem está com o contrato.",
      }),
      after,
    );
  }

  const integration = await integrationOf(attendance, connection);
  const whyNot = integrationWhyNot(integration, attendance, connection);
  const integrates = integration?.integrated === false && whyNot === null;

  await database.query({
    text: "UPDATE bot_attendances SET integrated = $2, integrates = $3 WHERE id = $1;",
    values: [attendance.id, integration?.integrated ?? null, integrates],
  });
  // From here on a notice of this contract is news
  await listen(connection, attendance, { baseline: true });
  await end(step, "done", {
    ...seen(after),
    integrated: integration?.integrated ?? null,
    integrates,
    why_not: integration?.integrated ? null : whyNot,
  });
}

// Whether the contract was sent to the ERP, or null when the source does not say
async function integrationOf(attendance, connection) {
  if (!connection.readsIntegration) {
    return null;
  }

  try {
    return await connection.readIntegration(
      attendance.source_code,
      attendance.city_code,
    );
  } catch (error) {
    console.error(
      `[worker] bot attendance ${attendance.id}: the integration was not read: ${publicError(error).message}`,
    );
    return null;
  }
}

// Why the bot does not send a contract that is not in the ERP yet, or null when it does: the source
// does not say (unread), the product only goes once its review is approved (after_review), someone else
// sends it in the city (city) or the profile has no such call (no_write)
function integrationWhyNot(integration, attendance, connection) {
  if (!integration) {
    return "unread";
  }

  if (!integration.beforeReview) {
    return "after_review";
  }

  if (noIntegrationCities().has(String(attendance.city_code))) {
    return "city";
  }

  return connection.writes.integrate ? null : "no_write";
}

async function sendMessage({ attendance, step, connection }) {
  const failure = await writeOnce(step, () =>
    connection.sendChatMessage(attendance.source_code, messageOf(step.text)),
  );

  return failure ? await fail(step, failure) : await end(step, "done");
}

async function integrate({ attendance, step, connection }) {
  const before = await connection.readIntegration(
    attendance.source_code,
    attendance.city_code,
  );

  if (!before?.integrated) {
    const failure = await writeOnce(step, () =>
      connection.integrate(attendance.source_code),
    );

    // The source's own answer is what says it went: the list may take a while to show it
    if (failure && !(await integrationOf(attendance, connection))?.integrated) {
      return await fail(step, failure);
    }
  }

  await database.query({
    text: "UPDATE bot_attendances SET integrated = true WHERE id = $1;",
    values: [attendance.id],
  });
  await end(step, "done", { already: Boolean(before?.integrated) });
}

// The same reading, audit and opinion as a contract sent to the bot from its page
async function checkContract({ attendance, step, connection, signal, tools }) {
  if (!tools.open) {
    tools.reader = tools.documents?.open() ?? null;
    tools.looker = tools.vision?.open() ?? null;
    tools.open = true;
  }

  const checked = await botReview.checkNow(attendance.contract_id, {
    userId: attendance.user_id,
    connection,
    reader: tools.reader,
    looker: tools.looker,
    signal,
  });

  if (checked.status !== "done") {
    return await fail(step, checked.error);
  }

  await keepOpinion(attendance.id, checked, checked.id);
  await end(step, "done", {
    verdict: checked.verdict,
    status_after: checked.status_after,
  });
}

async function keepOpinion(attendanceId, opinion, botReviewId = null) {
  await database.query({
    text: `
      UPDATE bot_attendances
      SET verdict = $2, reasons = $3, bot_review_id = COALESCE($4, bot_review_id)
      WHERE id = $1;`,
    values: [
      attendanceId,
      opinion?.verdict ?? null,
      opinion?.reasons ? JSON.stringify(opinion.reasons) : null,
      botReviewId,
    ],
  });
}

// The bot's opinion with what was just read: a request or a finding may have come since the review
async function opinionNow(attendance) {
  const opinion = await review.ofContract(attendance.contract_id);
  await keepOpinion(attendance.id, opinion);

  return opinion?.verdict ?? null;
}

async function collect({ attendance, step, connection }) {
  const current = await readAgain(attendance.contract_id, connection);

  if (!reviewRules.statuses.includes(current.status)) {
    return await refuse(
      step,
      `O contrato não está mais em conferência: está ${contractStatus.find(current.status).label}. Nada foi enviado.`,
    );
  }

  if (["unchecked", "unavailable"].includes(current.signatureState)) {
    return await refuse(
      step,
      "A assinatura do contrato não pôde ser lida. Nada foi enviado.",
    );
  }

  // Someone sent it meanwhile: nothing to send
  if (current.signatureState !== "not_sent") {
    return await end(step, "done", { ...seen(current), already: true });
  }

  if (!botAttendanceRules.isClean(await opinionNow(attendance))) {
    return await refuse(
      step,
      "Apareceu algo a resolver desde a conferência. Nada foi enviado.",
    );
  }

  const prepared = await connection.prepareSignature(attendance.source_code);

  if (!prepared.ready) {
    return await refuse(step, prepared.reason);
  }

  const failure = await writeOnce(step, () =>
    connection.startSignature(attendance.source_code, prepared),
  );
  const after = await readAgain(attendance.contract_id, connection);

  return !["not_sent", "unchecked", "unavailable"].includes(
    after.signatureState,
  )
    ? await end(step, "done", seen(after))
    : await fail(
        step,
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

async function approve({ attendance, step, connection }) {
  const current = await readAgain(attendance.contract_id, connection);

  if (!reviewRules.statuses.includes(current.status)) {
    return await refuse(
      step,
      `O contrato não está mais em conferência: está ${contractStatus.find(current.status).label}. Nada foi mudado.`,
    );
  }

  if (!contractActionRules.isSigned(current.signatureState)) {
    return await refuse(
      step,
      "Falta a assinatura do corretor ou do comprador. Nada foi aprovado.",
    );
  }

  if ((await opinionNow(attendance)) !== "approve") {
    return await refuse(
      step,
      "Apareceu algo a resolver desde a conferência. Nada foi aprovado.",
    );
  }

  const failure = await writeOnce(step, () =>
    connection.approve(attendance.source_code),
  );
  const after = await readAgain(attendance.contract_id, connection);

  return after.status === "approved"
    ? await end(step, "done", seen(after))
    : await fail(step, failure ?? unconfirmed("aprovou", after), after);
}

async function release({ attendance, step, connection }) {
  const current = await readAgain(attendance.contract_id, connection);

  if (current.status !== "in_review") {
    return await refuse(
      step,
      `Só um contrato Em conferência volta para a fila, e este está ${contractStatus.find(current.status).label}. Nada foi mudado.`,
    );
  }

  const failure = await writeOnce(step, () =>
    connection.release(attendance.source_code),
  );
  const after = await readAgain(attendance.contract_id, connection);

  return after.status === "awaiting"
    ? await end(step, "done", seen(after))
    : await fail(
        step,
        failure ?? unconfirmed("devolveu o contrato para a fila", after),
        after,
      );
}

// The wait for the signatures: the bot looks at the contract when a notice of it comes or when the
// time is up, and not in between. Gives true when the broker and the buyer have signed.
async function watchSignatures(attendance, step) {
  const late = step.status === "late";

  if (late && Date.now() - step.finished_at.getTime() > lateListenMs()) {
    return false;
  }

  const due = !late && Date.now() >= step.due_at.getTime();

  try {
    const connection = await connect();
    const noticed = await listen(connection, attendance);

    if (!due && noticed === 0) {
      return false;
    }

    const current = await readAgain(attendance.contract_id, connection);

    if (contractActionRules.isSigned(current.signatureState)) {
      await end(step, "done", { ...seen(current), ...(late && { late }) });
      await advance(attendance.id);
      return true;
    }

    if (due) {
      await end(step, "late", seen(current));
    }
  } catch (error) {
    console.error(
      `[worker] bot attendance ${attendance.id}: the signatures were not read: ${publicError(error).message}`,
    );

    // The time is up and the contract cannot be read: a person decides
    if (due) {
      await end(step, "late", null, publicError(error));
    }
  }

  return false;
}

// One read of the notification center of the robot's account, no more often than the bell's beat.
// Gives how many new notices are of this attendance's contract. With baseline, it only marks how far
// the notices go now.
async function listen(connection, attendance, { baseline = false } = {}) {
  if (!connection.readsNotifications) {
    return 0;
  }

  const bell = (
    await database.query("SELECT last_code, checked_at FROM bot_bell;")
  ).rows[0];

  if (
    !baseline &&
    bell?.checked_at &&
    Date.now() - bell.checked_at.getTime() < bellMs() * 0.8
  ) {
    return 0;
  }

  let notices;

  try {
    notices = await connection.readNotifications();
  } catch (error) {
    console.error(
      `[worker] the notification center was not read: ${publicError(error).message}`,
    );
    return 0;
  }

  const lastCode = bell?.last_code ?? null;
  const newest = notices.reduce((most, item) => Math.max(most, item.code), 0);

  await database.query({
    text: `
      INSERT INTO bot_bell (id, last_code, checked_at) VALUES (true, $1, now())
      ON CONFLICT (id) DO UPDATE
      SET last_code = GREATEST(COALESCE(bot_bell.last_code, 0), EXCLUDED.last_code),
        checked_at = now();`,
    values: [newest],
  });

  // The first read ever has nothing to compare with
  if (baseline || lastCode === null) {
    return 0;
  }

  const mine = notices.filter(
    (item) =>
      item.code > Number(lastCode) &&
      item.contract === Number(attendance.source_code),
  ).length;

  if (mine > 0) {
    await database.query({
      text: "UPDATE bot_attendances SET noticed_at = now(), notices = notices + $2 WHERE id = $1;",
      values: [attendance.id, mine],
    });
  }

  return mine;
}

// After a step ends: the attendance ends, the next step is added, or nothing when a person has to
// decide or a step is already on its way. Gives true when the step added is one the bot does by itself.
async function advance(attendanceId) {
  const attendance = await findOpen(attendanceId);

  if (!attendance) {
    return false;
  }

  const steps = await stepsOf(attendanceId);

  if (steps.some((step) => botAttendanceRules.isActive(step.status))) {
    return false;
  }

  const move = botAttendanceRules.next(factsOf(attendance, steps));

  if (move.end) {
    await close(
      attendanceId,
      move.end,
      move.end === "refused" || move.end === "failed"
        ? (steps[0]?.error ?? null)
        : null,
    );
    return false;
  }

  if (!move.step) {
    return false;
  }

  return (
    (await addStep(attendanceId, move.step)) &&
    Boolean(botAttendanceRules.find(move.step).auto)
  );
}

// A new step at the end of the attendance: waiting for the go-ahead when it writes, on its way when it
// does not or when the click is the go-ahead. The wait for the signatures ends some minutes after the
// contract was sent to be signed, or after now when the request was there before the bot; with dueNow
// (a person's "look again") it ends now. Gives whether it was added: there is one step on its way at a
// time.
async function addStep(
  attendanceId,
  kind,
  { userId = null, dueNow = false } = {},
) {
  const definition = botAttendanceRules.find(kind);
  const status =
    kind === "wait_signatures"
      ? "running"
      : definition.auto || definition.asked || userId !== null
        ? "queued"
        : "waiting";
  const inserted = await database.query({
    text: `
      INSERT INTO bot_attendance_steps (
        attendance_id, kind, status, text, decided_by, decided_at, due_at, started_at
      )
      VALUES (
        $1::uuid, $2::varchar, $3::varchar, $4::varchar, $5::uuid,
        CASE WHEN $5::uuid IS NULL THEN NULL ELSE now() END,
        CASE
          WHEN $2::varchar <> 'wait_signatures' THEN NULL
          WHEN $6::boolean THEN now()
          ELSE COALESCE(
            (
              SELECT written_at FROM bot_attendance_steps
              WHERE attendance_id = $1::uuid AND kind = 'collect' AND status = 'done'
              ORDER BY position DESC
              LIMIT 1
            ),
            now()
          ) + make_interval(secs => $7::double precision)
        END,
        CASE WHEN $2::varchar = 'wait_signatures' THEN now() ELSE NULL END
      )
      ON CONFLICT DO NOTHING;`,
    values: [
      attendanceId,
      kind,
      status,
      definition.message ?? null,
      userId,
      dueNow,
      signatureWaitMs() / 1_000,
    ],
  });

  return inserted.rowCount === 1;
}

async function close(attendanceId, status, error = null) {
  await database.query({
    text: `
      UPDATE bot_attendances SET status = $2, error = $3, finished_at = now()
      WHERE id = $1 AND status = 'open';`,
    values: [attendanceId, status, error && JSON.stringify(error)],
  });
}

// Reads the contract again (list, chat and signature, whatever its status) and gives what the steps
// need
async function readAgain(contractId, connection) {
  const refreshed = await contractRefresh.readNow(contractId, connection, {
    onTheirWay: true,
    receivers: false,
  });

  if (refreshed.status === "failed") {
    throw new SourceError({
      message: `A leitura do contrato antes ou depois do passo falhou: ${refreshed.error?.message ?? "sem motivo"}`,
      action:
        refreshed.error?.action ??
        "Confira o contrato no sistema de origem antes de pedir de novo.",
    });
  }

  const { rows } = await database.query({
    text: `
      SELECT contracts.status, COALESCE(contract_signatures.state, 'unchecked') AS signature_state
      FROM contracts
      LEFT JOIN contract_signatures ON contract_signatures.contract_id = contracts.id
      WHERE contracts.id = $1;`,
    values: [contractId],
  });

  return { status: rows[0].status, signatureState: rows[0].signature_state };
}

// What a reading saw, as a step keeps it
function seen(read) {
  return { status_after: read.status, signature_after: read.signatureState };
}

function unconfirmed(what, after) {
  return new SourceError({
    message: `O sistema de origem respondeu que ${what}, mas o contrato aparece como ${contractStatus.find(after.status).label}.`,
    action: "Confira o contrato no sistema de origem.",
  });
}

// The write, once: written_at is set before it goes, and a step that has it never writes again. A
// failure is returned, for the reading after it to say whether the change went through anyway.
async function writeOnce(step, write) {
  const marked = await database.query({
    text: "UPDATE bot_attendance_steps SET written_at = now() WHERE id = $1 AND written_at IS NULL;",
    values: [step.id],
  });

  if (marked.rowCount === 0) {
    throw new ServiceError({
      message: "Este passo já escreveu no sistema de origem uma vez.",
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

// How the step ended. A step a person left out meanwhile stays as they left it.
async function end(step, status, result = null, error = null) {
  await database.query({
    text: `
      UPDATE bot_attendance_steps
      SET status = $2, result = $3, error = $4, finished_at = now()
      WHERE id = $1 AND status IN ('running', 'late');`,
    values: [
      step.id,
      status,
      result && JSON.stringify(result),
      error && JSON.stringify(error),
    ],
  });
}

// Nothing was written: the reason is the error's message
async function refuse(step, message) {
  await end(step, "refused", null, {
    name: "RefusedError",
    message,
    action: "Nada foi mudado no sistema de origem.",
  });
}

// error: what was thrown, or what another part already made fit to show. after: what the reading after
// the write saw.
async function fail(step, error, after = null) {
  const shown = publicError(error);

  console.error(
    `[worker] bot attendance step ${step.id} (${step.kind}) failed: ${shown.message}`,
    shown.name === "InternalServerError" && error instanceof Error ? error : "",
  );

  await end(step, "failed", after && seen(after), shown);
}

function publicError(error) {
  if (!(error instanceof Error)) {
    const { name, message, action } = error ?? INTERRUPTED;
    return { name, message, action };
  }

  const shown =
    error instanceof SourceError || error instanceof ServiceError
      ? error
      : new InternalServerError({ cause: error });
  const { name, message, action } = shown.toJSON();

  return { name, message, action };
}

// A step the worker was doing when it stopped would stay on its way forever. It ends as a failure, and
// the same step is offered again for a person to decide: what it had to write may or may not have gone.
async function failInterrupted() {
  await database.query({
    text: `
      UPDATE bot_attendance_steps SET status = 'failed', error = $1, finished_at = now()
      WHERE status = 'running' AND kind <> 'wait_signatures';`,
    values: [JSON.stringify(INTERRUPTED)],
  });

  // The next step of the open attendance, also when the worker stopped between the end of a step and
  // the next one. A step the bot does by itself waits for the first beat of the bell.
  const open = await findOpen();

  if (open) {
    await advance(open.id);
  }
}

// The open attendance (there is one at most), or the one of that id if it is still open
async function findOpen(id = null) {
  const { rows } = await database.query({
    text: `
      SELECT ${COLUMNS} ${FROM}
      WHERE bot_attendances.status = 'open' AND ($1::uuid IS NULL OR bot_attendances.id = $1::uuid);`,
    values: [id],
  });

  return rows[0] ?? null;
}

async function stepsOf(attendanceId) {
  const { rows } = await database.query({
    text: `SELECT ${STEP_COLUMNS} FROM bot_attendance_steps WHERE attendance_id = $1 ORDER BY position;`,
    values: [attendanceId],
  });

  return rows;
}

async function lastStep(attendanceId) {
  return (await stepsOf(attendanceId)).at(-1) ?? null;
}

function factsOf(row, steps) {
  return {
    steps,
    integrates: row.integrates,
    verdict: row.verdict,
    status: row.contract_status,
    signature: row.signature_state,
  };
}

async function serialize(row, user) {
  const steps = await stepsOf(row.id);
  const open = row.status === "open";
  const facts = factsOf(row, steps);

  return {
    id: row.id,
    status: row.status,
    source_code: Number(row.source_code),
    city: row.city_name,
    development: row.development,
    identifier: row.identifier,
    ...contract.unitOf(row.identifier),
    broker: row.broker,
    ...(authorization.canSeeReviewers(user) ? { reviewer: row.reviewer } : {}),
    contract_status: row.contract_status,
    signature_state: row.signature_state,
    integrated: row.integrated,
    integrates: row.integrates,
    verdict: row.verdict,
    reasons: row.reasons,
    // Who wrote last in the contract's chat, as the last reading of it saw
    last_message: row.last_message,
    noticed_at: row.noticed_at?.toISOString() ?? null,
    notices: row.notices,
    hold: open ? botAttendanceRules.standing(facts).hold : null,
    options: open ? botAttendanceRules.options(facts) : [],
    error: row.error,
    steps: steps.map((step) => ({
      id: step.id,
      kind: step.kind,
      status: step.status,
      text: step.text,
      result: step.result,
      error: step.error,
      due_at: step.due_at?.toISOString() ?? null,
      created_at: step.created_at.toISOString(),
      started_at: step.started_at?.toISOString() ?? null,
      finished_at: step.finished_at?.toISOString() ?? null,
    })),
    created_at: row.created_at.toISOString(),
    finished_at: row.finished_at?.toISOString() ?? null,
  };
}

const botAttendance = {
  bellMs,
  request,
  overview,
  findById,
  decide,
  hasWork,
  work,
  failInterrupted,
};

export default botAttendance;
