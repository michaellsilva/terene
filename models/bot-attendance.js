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
import botMessages from "#models/bot-messages.js";
import botReview from "#models/bot-review.js";
import contract from "#models/contract.js";
import contractActionRules from "#models/contract-action-rules.js";
import contractRefresh from "#models/contract-refresh.js";
import contractStatus from "#models/contract-status.js";
import pendency from "#models/pendency.js";
import reviewRules from "#models/review-rules.js";
import review from "#models/review.js";
import sourceLimit from "#models/source-limit.js";

// The review bot attending contracts by itself, as a reviewer does: it takes a contract awaiting review
// for the robot's account, tells the broker in the chat, sends the contract to the ERP where that is the
// reviewer's job, checks it, asks the broker for what is left to fix, sends it to be signed when nothing
// is, approves it once the broker and the buyer have signed and sends the bill of the commission. Every
// step that changes the source system waits for a person's go-ahead on the bot's page, writes once at
// most and is confirmed by reading the contract again; nothing is written without SOURCE_WRITES=on in
// the worker's environment.
// A person hands it a contract, or it picks one itself at each time of BOT_ATTENDANCE_CRON, never more
// than BOT_DAILY_LIMIT in a day. It has one contract in its hands at a time: the ones waiting for the
// broker or for the signatures, which may take a day, are parked and do not hold up the next one.
// While they wait the bot does not read the chat of each one again and again: it reads the notification
// center of the robot's account, one request for every contract, and looks at a contract only when a
// notice of it comes, when the time to sign is up or, during the day, once in a long while.
// Before a write that follows a go-ahead it reads the chat once: a broker who wrote meanwhile, whom the
// person did not see, leaves the step for them to decide again.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MESSAGE_MAX_LENGTH = 1000;
const RECENT_LIMIT = 20;
// The names of the values a save changed on its own, told in the error of the step
const CHANGED_SHOWN = 5;
const TIME_ZONE = "America/Sao_Paulo";
// How many contracts awaiting review the bot looks at, the oldest first, to find one that still is
const CANDIDATES = 3;
// A contract waiting for longer than this is listened to less often
const FRESH_WAIT_MS = 60 * 60_000;
const SLOW_BELL = 3;
// How often the worker sees whether there is something to do: only Terene's own database is asked
const LONGEST_BEAT_MS = 60_000;
// The hours of the day in which the bot reads the notification center and looks at the signatures
// without a notice, in Brasília: from the first to before the second. BOT_WATCH_HOURS changes them.
const DEFAULT_WATCH_HOURS = "7-20";
// The sign-in is kept this long between two requests: longer than the slow bell, for the reading of the
// notification center not to sign in again each time
const CONNECTION_IDLE_MS = 30 * 60_000;

// The steps that are up to the broker or the client
const WAITS = botAttendanceRules.steps
  .filter(({ waits }) => waits)
  .map(({ id }) => id);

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
  bot_attendances.scheduled, bot_attendances.parked, bot_attendances.looked_at,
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
  return (Number.isFinite(seconds) && seconds > 0 ? seconds : 300) * 1_000;
}

function beatMs() {
  return Math.min(bellMs(), LONGEST_BEAT_MS);
}

// For how long after the time is up the bot still waits for the signatures by itself: three days
function lateListenMs() {
  const minutes = Number(process.env.BOT_LATE_LISTEN_MINUTES);
  return (Number.isFinite(minutes) && minutes >= 0 ? minutes : 4_320) * 60_000;
}

// How long the broker has to be quiet, after a notice, for the bot to check the contract again: a person
// sends a few messages and files in a row
function replyQuietMs() {
  const minutes = Number(process.env.BOT_REPLY_QUIET_MINUTES);
  return (Number.isFinite(minutes) && minutes >= 0 ? minutes : 5) * 60_000;
}

// How often the bot looks at the signatures of a contract nobody sent a notice of. An empty value or 0
// turns it off.
function lookMs() {
  const setting = process.env.BOT_SIGNATURE_LOOK_MINUTES ?? "60";
  const minutes = Number(setting);
  return Number.isFinite(minutes) && minutes > 0 ? minutes * 60_000 : null;
}

// The cities the bot picks contracts from by itself ("10,20"), or null for all of them
function pickedCities() {
  const codes = codesOf(process.env.BOT_ATTENDANCE_CITIES);
  return codes.length > 0 ? codes : null;
}

// The cities where the contract reaches the review already sent to the ERP by someone else (the sales
// stand, during a launch): there the bot never sends it
function noIntegrationCities() {
  return new Set(codesOf(process.env.BOT_NO_INTEGRATION_CITIES));
}

// The cities where the ERP issues the bill of the commission by itself: there the bot neither looks for
// the installment nor sends a bill, and when it tells the broker of the approval it asks whether the
// client got the bill, which nobody sees on the source system
function noBillCities() {
  return new Set(codesOf(process.env.BOT_NO_BILL_CITIES));
}

function codesOf(setting = "") {
  return setting
    .split(",")
    .map((code) => code.trim())
    .filter(Boolean);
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

  // A second click on the same contract finds the first one
  const before = (await findOpen()).find((row) => row.contract_id === found.id);

  if (before) {
    return { attendance: await serialize(before, user), created: false };
  }

  const today = await usedToday();

  if (today && today.used >= today.limit) {
    throw new ValidationError({
      message: `O bot já assumiu ${today.used} contratos hoje, o limite do dia.`,
      action: "Deixe o contrato com ele amanhã, ou com um conferente.",
    });
  }

  const id = await insert(found.id, { userId: user.id });

  if (id === null) {
    throw new ValidationError({
      message: "O bot já está com um contrato.",
      action:
        "Ele confere um contrato de cada vez: decida o que ele espera, ou pare o atendimento em andamento.",
    });
  }

  try {
    await wake();
  } catch (error) {
    await close(id, "failed", publicError(error));
    throw error;
  }

  return { attendance: await findById(id, user), created: true };
}

// The attendance and its first step together: an attendance never stays without a step. Handed by a
// person, the bot takes the contract right away; picked by the bot, it waits for the go-ahead. Null when
// the bot already has a contract in its hands, or this one.
async function insert(contractId, { userId = null, scheduled = false } = {}) {
  const inserted = await database.query({
    text: `
      WITH attendance AS (
        INSERT INTO bot_attendances (contract_id, user_id, scheduled)
        VALUES ($1, $2::uuid, $3::boolean)
        ON CONFLICT DO NOTHING
        RETURNING id
      )
      INSERT INTO bot_attendance_steps (attendance_id, kind, status, decided_by, decided_at)
      SELECT
        id, 'take', CASE WHEN $3::boolean THEN 'waiting' ELSE 'queued' END, $2::uuid,
        CASE WHEN $3::boolean THEN NULL ELSE now() END
      FROM attendance
      RETURNING attendance_id;`,
    values: [contractId, userId, scheduled],
  });

  return inserted.rows[0]?.attendance_id ?? null;
}

// How many contracts the bot took today and the most it may take, or null without a limit or before the
// worker counted one
async function usedToday() {
  const counted = (await sourceLimit.today()).find(
    ({ kind }) => kind === "bot_contract",
  );

  return counted ? { used: counted.used, limit: counted.limit } : null;
}

// Run by the worker at each time of BOT_ATTENDANCE_CRON: the bot picks the contract that has waited for
// review the longest, and a person says whether it takes it. A contract it already attended is left to
// the reviewers. The list is of the latest reading, so each candidate is read again first. Gives
// { attendance: id, sourceCode } or { skipped }, why nothing was picked.
async function pick({ signal } = {}) {
  if (process.env.SOURCE_WRITES !== "on") {
    return { skipped: "writes_off" };
  }

  if (!(await sourceLimit.allowsRound("bot_contract"))) {
    return { skipped: "limit" };
  }

  if (await hasInHand()) {
    return { skipped: "busy" };
  }

  const { rows } = await database.query({
    text: `
      SELECT contracts.id, contracts.source_code
      FROM contracts
      WHERE contracts.last_reading_id = (
          SELECT id FROM readings WHERE status = 'done' ORDER BY finished_at DESC LIMIT 1
        )
        AND contracts.status = 'awaiting'
        AND ($1::text[] IS NULL OR contracts.city_code = ANY($1::text[]))
        AND NOT EXISTS (
          SELECT 1 FROM bot_attendances
          WHERE bot_attendances.contract_id = contracts.id AND bot_attendances.status <> 'refused'
        )
      ORDER BY contracts.sent_at NULLS LAST, contracts.source_code
      LIMIT $2;`,
    values: [pickedCities(), CANDIDATES],
  });

  for (const candidate of rows) {
    if (signal?.aborted) {
      return { skipped: "stopped" };
    }

    const current = await readAgain(candidate.id, await connect());

    if (current.status !== "awaiting") {
      continue;
    }

    const id = await insert(candidate.id, { scheduled: true });

    return id === null
      ? { skipped: "busy" }
      : { attendance: id, sourceCode: Number(candidate.source_code) };
  }

  return { skipped: "none" };
}

// Whether a contract is in the bot's hands: open, and never parked yet
async function hasInHand() {
  const { rows } = await database.query(
    "SELECT EXISTS (SELECT 1 FROM bot_attendances WHERE status = 'open' AND NOT parked) AS busy;",
  );

  return rows[0].busy;
}

// What the page of the bot's attendance shows: the open ones, the ones waiting for a person first,
// whether the bot has a contract in its hands and whether it is of a city the user does not see, how
// many it took today and the latest ones that ended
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
  const all = await Promise.all(rows.map((row) => serialize(row, user)));
  const open = all
    .filter(({ status }) => status === "open")
    .sort(
      (first, second) =>
        Number(needsPerson(second)) - Number(needsPerson(first)),
    );
  const busy = await hasInHand();

  return {
    open,
    waiting_count: open.filter(needsPerson).length,
    busy,
    busy_elsewhere:
      busy && !rows.some((row) => row.status === "open" && !row.parked),
    today: await usedToday(),
    recent: all.filter(({ status }) => status !== "open"),
  };
}

// Whether an open attendance stands still until a person decides: a step waits for the go-ahead, or the
// bot stopped. A contract only late to be signed still goes on by itself.
function needsPerson({ steps, hold }) {
  return (
    steps.at(-1)?.status === "waiting" ||
    (hold !== null && hold !== "signature_late")
  );
}

// How many attendances of the cities the user sees wait for a person: the number on the bot's tab
async function countWaiting(user) {
  const rows = (await findOpen()).filter((row) =>
    authorization.canSeeCity(user, row.city_code),
  );
  const open = await Promise.all(rows.map((row) => serialize(row, user)));

  return open.filter(needsPerson).length;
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
// waits go ahead (with the message as they left it); "skip" leaves it out; "asked" leaves the request
// for a correction out because the person made it themself, and the bot waits for the broker all the
// same; { decision: "ask", text } sends the broker a request in the person's own words, for something
// the check did not see, in the place of whatever waited, and the bot waits for the answer; "review"
// checks the contract again; "look" looks at the signatures again after the time was up;
// "bill" looks for the bill's installment again; "release" gives the contract back to the queue; "stop"
// ends the attendance and leaves the contract as it is, once the step on its way ends.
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

    // "asked": the person asked the broker themself. The words the bot had ready do not go, and are not
    // kept as if they had.
    case "skip":
    case "asked": {
      if (input?.step_id !== waiting.id) {
        throw stale;
      }

      const asked = decision.id === "asked";
      const moved = await database.query({
        text: `
          UPDATE bot_attendance_steps
          SET status = 'skipped', decided_by = $2, decided_at = now(), finished_at = now(),
            text = CASE WHEN $3::boolean THEN NULL ELSE text END,
            result = CASE WHEN $3::boolean THEN '{"asked": true}'::jsonb ELSE result END
          WHERE id = $1 AND status = 'waiting';`,
        values: [waiting.id, user.id, asked],
      });

      if (moved.rowCount === 0) {
        throw stale;
      }

      // A notice of the contract came since the bot checked it: the answer may be there already, and
      // the wait would only hear the next one
      if (
        asked &&
        before.noticed_at !== null &&
        new Date(before.noticed_at) > new Date(waiting.created_at)
      ) {
        if (!(await addStep(id, "review", { userId: user.id }))) {
          throw stale;
        }

        await wake();
        break;
      }

      // The step after it may be one the bot does by itself
      if (await advance(id)) {
        await wake();
      }

      break;
    }

    // What the person saw and the check did not. Nothing of it is kept besides the words, which go to
    // the chat as any other message of the bot: after one reading of it, and once.
    case "ask": {
      const text = messageOf(input?.text);

      await leaveOut(id, user.id);

      if (!(await addStep(id, "ask_broker", { userId: user.id, text }))) {
        throw stale;
      }

      await wake();
      break;
    }

    case "review":
    case "look":
    case "bill": {
      const kind = {
        review: "review",
        look: "wait_signatures",
        bill: "find_bill",
      }[decision.id];

      // The bot no longer waits for the broker's answer
      await leaveOut(id, user.id);

      if (!(await addStep(id, kind, { userId: user.id, dueNow: true }))) {
        throw stale;
      }

      await wake();
      break;
    }

    case "release":
      await leaveOut(id, user.id);

      if (!(await addStep(id, "release", { userId: user.id }))) {
        throw stale;
      }

      await wake();
      break;

    // Approved already, only the bill or the notice is left to a person
    case "stop":
      await leaveOut(id, user.id);
      await close(
        id,
        before.steps.some(
          ({ kind, status }) => kind === "approve" && status === "done",
        )
          ? "done"
          : "stopped",
      );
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
// its turn, and the wait for the broker or for the signatures, are left out. A step being done ends
// first.
async function leaveOut(attendanceId, userId) {
  await database.query({
    text: `
      UPDATE bot_attendance_steps
      SET status = 'skipped', decided_by = $2, decided_at = now(), finished_at = now()
      WHERE attendance_id = $1
        AND (status IN ('waiting', 'queued') OR (status = 'running' AND kind = ANY($3)));`,
    values: [attendanceId, userId, WAITS],
  });
}

// Wakes the worker: the rows are the work, the job only says there is some
async function wake() {
  await queue.send(queue.names.botAttendances, {});
}

// Whether the worker has something to do by itself: a step with its go-ahead, or contracts waiting for
// the broker or for the signatures (also for some days after the time to sign was up, to see them when
// they come). The worker asks this at every beat of the bell.
async function hasWork() {
  const steps = await latestSteps();

  return steps.some((step) => step.status === "queued" || isWatched(step));
}

// The latest step of each open attendance
async function latestSteps() {
  const { rows } = await database.query(`
    SELECT DISTINCT ON (attendance_id) ${STEP_COLUMNS}
    FROM bot_attendance_steps
    WHERE attendance_id IN (SELECT id FROM bot_attendances WHERE status = 'open')
    ORDER BY attendance_id, position DESC;
  `);

  return rows;
}

function isWatched(step) {
  return (
    botAttendanceRules.isWait(step.kind) &&
    (step.status === "running" ||
      (step.status === "late" &&
        Date.now() - step.finished_at.getTime() < lateListenMs()))
  );
}

// Run by the worker when a job wakes it: goes on with the open attendances, one step at a time, until
// each waits for a person, for the broker or for the signatures, and listens to the notification center
// for the ones that wait. documents and vision are infra/documents.js and infra/vision.js, which only
// the worker loads.
async function work({ signal, documents = null, vision = null } = {}) {
  const tools = { documents, vision, reader: null, looker: null, open: false };

  try {
    while (!signal?.aborted) {
      const attendances = await findOpen();
      const steps = new Map(
        (await latestSteps()).map((step) => [step.attendance_id, step]),
      );
      const queued = attendances.find(
        ({ id }) => steps.get(id)?.status === "queued",
      );

      if (queued) {
        await runStep(queued, steps.get(queued.id), { signal, tools });
        continue;
      }

      // A step that ended without the next one, as when the worker stopped in between: the next one now
      let moved = false;

      for (const { id } of attendances) {
        const step = steps.get(id);

        if (step && !botAttendanceRules.isActive(step.status)) {
          moved = (await advance(id)) || moved;
        }
      }

      if (moved) {
        continue;
      }

      const watched = attendances.filter(({ id }) => {
        const step = steps.get(id);
        return step && isWatched(step);
      });

      if (watched.length === 0 || !(await watch(watched, steps, signal))) {
        return;
      }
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
  fill: fillRegistration,
  notify_filled: sendMessage,
  ask_fix: sendMessage,
  ask_broker: sendMessage,
  send_back: sendBack,
  collect,
  notify_sent: sendMessage,
  approve,
  notify_approved: sendMessage,
  find_bill: findBill,
  bill: issueBill,
  send_bill: sendBill,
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

  const { write, hears } = botAttendanceRules.find(step.kind);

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
      } else if (hears && (await brokerWrote(attendance, connection))) {
        await leaveUnheard(step);
      } else {
        await RUN[step.kind]({ attendance, step, connection, signal, tools });
      }
    }
  } catch (error) {
    await fail(step, signal?.aborted ? INTERRUPTED : error);
  }

  await advance(attendance.id);
}

// Whether the broker wrote in the chat since it was last read: the person who gave the go-ahead did not
// see it. One request, and the chat as it is now stays for the page to show.
async function brokerWrote(attendance, connection) {
  if (!connection.readsChat) {
    return false;
  }

  const { rows } = await database.query({
    text: "SELECT id, source_code, client_name FROM contracts WHERE id = $1;",
    values: [attendance.contract_id],
  });
  await pendency.readContract(connection, rows[0]);

  return await brokerWroteSince(attendance);
}

// The same, after a reading of the contract that the step made itself. The source system tells the
// time of a message to the second: one of the broker's in the same second as the last one read from
// someone else is new all the same.
async function brokerWroteSince(attendance) {
  const { rows } = await database.query({
    text: "SELECT last_message FROM contract_pendencies WHERE contract_id = $1;",
    values: [attendance.contract_id],
  });
  const last = rows[0]?.last_message ?? null;
  const seen = attendance.last_message;

  return (
    last?.from === "broker" && !(seen?.from === "broker" && seen.at === last.at)
  );
}

// Nothing is written, and the same step is offered again: the second time, the message is one the
// person has had in sight
async function leaveUnheard(step) {
  await end(
    step,
    "refused",
    { unheard: true },
    {
      name: "RefusedError",
      message:
        "O corretor escreveu no chat depois da última leitura. Nada foi mudado.",
      action: "Leia a conversa no sistema de origem antes de decidir de novo.",
    },
  );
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

  if (!(await sourceLimit.take("bot_contract"))) {
    return await refuse(
      step,
      "O bot já assumiu hoje o limite de contratos do dia. Nada foi mudado.",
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
  const standBills = noIntegrationCities().has(String(attendance.city_code));
  const erpBills = noBillCities().has(String(attendance.city_code));

  await database.query({
    text: "UPDATE bot_attendances SET integrated = $2, integrates = $3 WHERE id = $1;",
    values: [attendance.id, integration?.integrated ?? null, integrates],
  });
  // From here on a notice of this contract is news
  await listen(connection, { taken: attendance.id });
  await end(step, "done", {
    ...seen(after),
    integrated: integration?.integrated ?? null,
    integrates,
    why_not: integration?.integrated ? null : whyNot,
    // The product only goes to the ERP once its review is approved: the bot sends it then
    integrates_after:
      integration?.integrated === false &&
      whyNot === "after_review" &&
      !standBills &&
      connection.writes.integrate,
    // Where the sales stand sends the contract to the ERP, it also takes the payment; and in some
    // cities the ERP issues the bill itself
    bills: connection.writes.bill && !standBills && !erpBills,
    erp_bills: erpBills,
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
  const text = await textNow(step);
  const failure = await writeOnce(step, () =>
    connection.sendChatMessage(attendance.source_code, text),
  );

  return failure ? await fail(step, failure) : await end(step, "done");
}

// The message as it goes: "bom dia" becomes "boa tarde" when the go-ahead came after noon
async function textNow(step) {
  const text = botMessages.greetNow(messageOf(step.text));

  if (text !== step.text) {
    await database.query({
      text: "UPDATE bot_attendance_steps SET text = $2 WHERE id = $1;",
      values: [step.id, text],
    });
  }

  return text;
}

// The installment of the commission, for a person to see before the bill is issued. Only a read.
async function findBill({ attendance, step, connection }) {
  const { integrated, installment } = await connection.readBill(
    attendance.source_code,
    attendance.city_code,
  );

  await end(step, "done", { integrated, installment });
}

async function issueBill({ attendance, step, connection }) {
  let already = false;
  const failure = await writeOnce(step, async () => {
    ({ already } = await connection.issueBill(
      attendance.source_code,
      attendance.city_code,
      await installmentOf(attendance.id),
    ));
  });

  return failure
    ? await fail(step, failure)
    : await end(step, "done", { already });
}

async function sendBill({ attendance, step, connection }) {
  // Only read when it goes, and never saved
  const content = await connection.readBillFile(
    attendance.source_code,
    attendance.city_code,
  );
  const text = await textNow(step);
  const failure = await writeOnce(step, () =>
    connection.sendChatBill(attendance.source_code, text, content),
  );

  return failure ? await fail(step, failure) : await end(step, "done");
}

// The installment the bot last found and a person saw
async function installmentOf(attendanceId) {
  return (await stepsOf(attendanceId)).findLast(
    ({ kind, status }) => kind === "find_bill" && status === "done",
  )?.result?.installment;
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
  openTools(tools);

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
    // Checked again with the same things to fix, the bot does not ask for them twice
    fixes: botMessages.fixesOf(checked.reasons),
    // Where the form of the review takes each thing to fix, only where the bot can send the contract
    // back to its broker: the step after the corrections is that
    ...(connection.writes.sendBack && {
      comments: connection.placeComments(
        botMessages.commentsOf(checked.reasons),
      ),
    }),
    // What a document attached shows, in blank or filled in another way, only where the bot can write
    // it: the next step is that
    ...(connection.writes.registration &&
      tools.looker?.read && {
        fillable: botMessages.fillableOf(checked.reasons),
      }),
  });
}

// The reader of the documents and the model that looks at them, opened once for the steps of a run
function openTools(tools) {
  if (!tools.open) {
    tools.reader = tools.documents?.open() ?? null;
    tools.looker = tools.vision?.open() ?? null;
    tools.open = true;
  }
}

// Writes in the registration what the documents attached show: the fields in blank, and the ones filled
// in another way. The documents are read again now, by the model, twice: what they say is in nobody's
// sight, and is kept nowhere. One save, and the registration is read again to see that nothing else
// changed.
async function fillRegistration({
  attendance,
  step,
  connection,
  signal,
  tools,
}) {
  openTools(tools);

  if (!tools.looker?.read) {
    return await refuse(
      step,
      "O modelo que lê os documentos está desligado neste worker. Nada foi mudado.",
    );
  }

  const { rows } = await database.query({
    text: "SELECT client_name, seller FROM contracts WHERE id = $1;",
    values: [attendance.contract_id],
  });
  // The go-ahead was for the fields the last check showed: nothing else is written, even when the
  // documents, read again now, show more
  const offered =
    (await stepsOf(attendance.id)).findLast(
      ({ kind, status }) => kind === "review" && status === "done",
    )?.result?.fillable ?? [];
  const before = tools.looker.close();
  const plan = await connection.planFill({
    clientName: rows[0].client_name,
    seller: rows[0].seller,
    vision: tools.looker,
    signal,
    only: offered.map(({ id, of, corrects }) => ({ id, of, corrects })),
  });
  const after = tools.looker.close();
  const seen = {
    // What the model was asked for this step, for the cost of the bot
    vision: {
      model: after.model,
      asked: after.asked - before.asked,
      input_tokens: after.input_tokens - before.input_tokens,
      output_tokens: after.output_tokens - before.output_tokens,
    },
    // What the documents show besides: for the next check to show, and a person to agree to
    ...(plan.left.length > 0 && { left: plan.left }),
  };

  if (plan.fields.length === 0) {
    return await end(step, "done", { filled: [], ...seen });
  }

  let saved = null;
  const failure = await writeOnce(step, async () => {
    saved = await plan.save();
  });
  const unexpected =
    failure ??
    (saved.changed.length > 0
      ? new SourceError({
          message: `O cadastro foi gravado, mas ${saved.changed.length === 1 ? "1 valor voltou diferente" : `${saved.changed.length} valores voltaram diferentes`} do que o bot mandou: ${saved.changed.slice(0, CHANGED_SHOWN).join(", ")}.`,
          action: "Confira o cadastro do cliente no sistema de origem.",
        })
      : null);

  if (unexpected) {
    const shown = publicError(unexpected);

    console.error(
      `[worker] bot attendance step ${step.id} (fill) failed: ${shown.message}`,
    );

    return await end(
      step,
      "failed",
      { written: true, filled: saved?.filled ?? [], ...seen },
      shown,
    );
  }

  await end(step, "done", { filled: saved.filled, ...seen });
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

  return opinion;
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

  if (await brokerWroteSince(attendance)) {
    return await leaveUnheard(step);
  }

  const opinion = await opinionNow(attendance);

  if (!botAttendanceRules.isClean(opinion?.verdict)) {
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

// Sends the contract back to its broker with what the last check found, commented on the form of the
// review as the person saw it before the go-ahead. The form is read first: with a verdict or a comment
// of someone else on it, nothing is written. Then the writes go one after the other, once: a failure
// in the middle is for a person to finish on the source system, and the bot stops there.
async function sendBack({ attendance, step, connection }) {
  const current = await readAgain(attendance.contract_id, connection);

  if (current.status !== "in_review") {
    return await refuse(
      step,
      `Só um contrato Em conferência é devolvido ao corretor, e este está ${contractStatus.find(current.status).label}. Nada foi mudado.`,
    );
  }

  if (await brokerWroteSince(attendance)) {
    return await leaveUnheard(step);
  }

  const comments =
    (await stepsOf(attendance.id)).findLast(
      ({ kind, status }) => kind === "review" && status === "done",
    )?.result?.comments ?? [];

  if (comments.length === 0) {
    return await refuse(
      step,
      "A conferência não deixou nada para comentar. Nada foi mudado.",
    );
  }

  const prepared = await connection.prepareSendBack(attendance.source_code);

  if (!prepared.ready) {
    return await refuse(step, prepared.reason);
  }

  const text = await textNow(step);
  const failure = await writeOnce(step, () =>
    connection.sendBack(attendance.source_code, { comments, text }),
  );
  const after = await readAgain(attendance.contract_id, connection);

  // The return is the last of the writes: with the contract with the broker, all of them went through,
  // even if the answer of the last one was lost
  if (after.status === "pending") {
    return await end(step, "done", {
      ...seen(after),
      comments: comments.length,
    });
  }

  const shown = publicError(
    failure ?? unconfirmed("devolveu o contrato ao corretor", after),
  );

  console.error(
    `[worker] bot attendance step ${step.id} (send_back) failed: ${shown.message}`,
  );

  // Refused at the first write, the form is as it was and the return may be offered again. Anything
  // else is for a person to finish.
  const untouched =
    Boolean(failure) &&
    (await isFormUntouched(connection, attendance.source_code));

  await end(
    step,
    "failed",
    untouched ? { untouched: true } : { written: true, ...seen(after) },
    shown,
  );
}

// Whether the form of the review has no verdict and no comment, read again after a return that failed.
// A read that fails says nothing, and then the form counts as written on.
async function isFormUntouched(connection, sourceCode) {
  try {
    return (await connection.prepareSendBack(sourceCode)).ready;
  } catch {
    return false;
  }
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

  if (await brokerWroteSince(attendance)) {
    return await leaveUnheard(step);
  }

  const opinion = await opinionNow(attendance);

  if (opinion?.verdict !== "approve") {
    return await refuse(
      step,
      opinion?.reasons.every(({ kind }) => kind === "old_registration")
        ? "O cadastro foi conferido há mais de 2 dias. Confira de novo antes de aprovar. Nada foi aprovado."
        : "Apareceu algo a resolver desde a conferência. Nada foi aprovado.",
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

// After the source system refused the sign-in or did not answer, the bot leaves it alone for some beats
let quietUntil = 0;

// One beat of the bell for the attendances that wait: reads the notification center, once for all of
// them, and looks at the contracts that have news. Gives whether any of them goes on.
async function watch(attendances, steps, signal) {
  if (Date.now() < quietUntil) {
    return false;
  }

  const listens = await isTimeToListen([...steps.values()].filter(isWatched));
  const now = Date.now();

  // Nothing to ask of the source system at this beat: not even a sign-in
  if (
    !listens &&
    !attendances.some((attendance) =>
      hasNews(attendance, steps.get(attendance.id), now),
    )
  ) {
    return false;
  }

  let moved = false;

  try {
    const connection = await connect();

    if (listens) {
      await listen(connection);
    }

    for (const attendance of await findOpen()) {
      const step = steps.get(attendance.id);

      if (
        !signal?.aborted &&
        step &&
        isWatched(step) &&
        hasNews(attendance, step, Date.now())
      ) {
        moved =
          (step.kind === "wait_broker"
            ? await answered(attendance, step)
            : await lookAtSignatures(attendance, step, connection)) || moved;
      }
    }
  } catch (error) {
    console.error(
      `[worker] the bot's bell was not read: ${publicError(error).message}`,
    );
    quietUntil = Date.now() + bellMs() * SLOW_BELL;
  }

  return moved;
}

// Whether a contract that waits has to be looked at: a notice came since the bot last looked (from the
// broker, once they have been quiet for a while), the time to sign is up or, during the day, nobody
// looked for long
function hasNews(attendance, step, now) {
  const looked = Math.max(
    step.started_at.getTime(),
    attendance.looked_at?.getTime() ?? 0,
  );
  const noticed = attendance.noticed_at?.getTime() ?? 0;

  if (step.kind === "wait_broker") {
    return noticed > looked && now - noticed >= replyQuietMs();
  }

  const every = lookMs();

  return (
    noticed > looked ||
    isDue(step, now) ||
    (every !== null && now - looked >= every && isWatchingHour(now))
  );
}

function isDue(step, now) {
  return step.status === "running" && now >= step.due_at.getTime();
}

function isWatchingHour(now) {
  const hour = Number(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: TIME_ZONE,
      hour: "2-digit",
      hourCycle: "h23",
    }).format(now),
  );

  const [, from, to] =
    /^(\d{1,2})-(\d{1,2})$/.exec(
      (process.env.BOT_WATCH_HOURS ?? DEFAULT_WATCH_HOURS).trim(),
    ) ?? /^(\d+)-(\d+)$/.exec(DEFAULT_WATCH_HOURS);

  return hour >= Number(from) && hour < Number(to);
}

// The broker wrote or sent something: the contract is checked again
async function answered(attendance, step) {
  await markLooked(attendance.id);
  await end(step, "done", { answered: true });

  return await advance(attendance.id);
}

// Gives true when the broker and the buyer have signed
async function lookAtSignatures(attendance, step, connection) {
  const late = step.status === "late";
  const due = isDue(step, Date.now());

  // Before the reading: a notice that comes during it is still news
  await markLooked(attendance.id);

  try {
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

    // The time is up and the contract cannot be read: a person may look, and so does the bot later on
    if (due) {
      await end(step, "late", null, publicError(error));
    }
  }

  return false;
}

async function markLooked(attendanceId) {
  await database.query({
    text: "UPDATE bot_attendances SET looked_at = now() WHERE id = $1;",
    values: [attendanceId],
  });
}

// The notification center is read at the bell's beat while a contract has just started to wait, and
// less often once all of them have waited for long
async function isTimeToListen(waiting) {
  const { rows } = await database.query("SELECT checked_at FROM bot_bell;");
  const checkedAt = rows[0]?.checked_at?.getTime() ?? 0;
  const fresh = waiting.some(
    (step) => Date.now() - step.started_at.getTime() < FRESH_WAIT_MS,
  );

  // Half a beat less, for a beat that comes a little early not to leave the reading to the next one
  return (
    isWatchingHour(Date.now()) &&
    Date.now() - checkedAt >= bellMs() * (fresh ? 1 : SLOW_BELL) - beatMs() / 2
  );
}

// One read of the notification center of the robot's account: each new notice of a contract the bot has
// open is counted on it. taken: the attendance that has just begun, whose notices up to now are not
// news.
async function listen(connection, { taken = null } = {}) {
  if (!connection.readsNotifications) {
    return;
  }

  const bell = (await database.query("SELECT last_code FROM bot_bell;"))
    .rows[0];
  let notices;

  try {
    notices = await connection.readNotifications();
  } catch (error) {
    console.error(
      `[worker] the notification center was not read: ${publicError(error).message}`,
    );
    return;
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
  if (lastCode === null) {
    return;
  }

  const news = notices
    .filter((item) => item.code > Number(lastCode) && item.contract !== null)
    .map((item) => item.contract);

  if (news.length > 0) {
    await database.query({
      text: `
        UPDATE bot_attendances
        SET noticed_at = now(), notices = notices + news.count
        FROM contracts, (
          SELECT source_code, count(*)::int AS count
          FROM unnest($1::bigint[]) AS source_code
          GROUP BY source_code
        ) AS news
        WHERE bot_attendances.status = 'open'
          AND ($2::uuid IS NULL OR bot_attendances.id <> $2::uuid)
          AND contracts.id = bot_attendances.contract_id
          AND contracts.source_code = news.source_code;`,
      values: [news, taken],
    });
  }
}

// After a step ends: the attendance ends, the next step is added, or nothing when a person has to
// decide or a step is already on its way. Gives true when the step added is one the bot does by itself.
async function advance(attendanceId) {
  const [attendance] = await findOpen(attendanceId);

  if (!attendance) {
    return false;
  }

  const steps = await stepsOf(attendanceId);

  if (steps.some((step) => botAttendanceRules.isActive(step.status))) {
    return false;
  }

  const facts = factsOf(attendance, steps);
  const move = botAttendanceRules.next(facts);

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

  const { auto, message, waits } = botAttendanceRules.find(move.step);
  // A person's request that did not go is offered again as they wrote it
  const text =
    move.step === "ask_broker"
      ? steps.findLast(({ kind }) => kind === "ask_broker").text
      : message
        ? botMessages.write(move.step, {
            seed: attendance.id,
            broker: attendance.broker,
            unit: unitOf(attendance.identifier),
            reasons: attendance.reasons,
            filled: steps.findLast(({ kind }) => kind === "fill")?.result
              ?.filled,
            bill: botAttendanceRules.willBill(facts),
            asks: botAttendanceRules.asksBill(facts),
            due: steps.findLast(({ kind }) => kind === "find_bill")?.result
              ?.installment?.due,
          })
        : null;

  return (
    (await addStep(attendanceId, move.step, { text })) &&
    Boolean(auto) &&
    !waits
  );
}

// "QD 01 LT 02", as the team says it, or nothing when the identifier is not a block and a lot
function unitOf(identifier) {
  const { block, lot } = contract.unitOf(identifier);

  return block && lot ? `QD ${block} LT ${lot}` : null;
}

// A new step at the end of the attendance: waiting for the go-ahead when it writes, on its way when it
// does not or when the click is the go-ahead. The wait for the signatures ends some minutes after the
// contract was sent to be signed, or after now when the request was there before the bot; with dueNow
// (a person's "look again") it ends now. From a wait on, the contract is out of the bot's hands, and it
// may take another one. Gives whether it was added: there is one step on its way at a time.
async function addStep(
  attendanceId,
  kind,
  { userId = null, dueNow = false, text = null } = {},
) {
  const definition = botAttendanceRules.find(kind);
  const status = definition.waits
    ? "running"
    : definition.auto || definition.asked || userId !== null
      ? "queued"
      : "waiting";
  const inserted = await database.query({
    text: `
      WITH parked AS (
        UPDATE bot_attendances SET parked = true
        WHERE id = $1::uuid AND $8::boolean AND NOT parked
      )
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
        CASE WHEN $8::boolean THEN now() ELSE NULL END
      )
      ON CONFLICT DO NOTHING;`,
    values: [
      attendanceId,
      kind,
      status,
      text,
      userId,
      dueNow,
      signatureWaitMs() / 1_000,
      Boolean(definition.waits),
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
      WHERE status = 'running' AND kind <> ALL($2);`,
    values: [JSON.stringify(INTERRUPTED), WAITS],
  });

  // The next step of each open attendance, also when the worker stopped between the end of a step and
  // the next one. A step the bot does by itself waits for the first beat of the bell.
  for (const { id } of await findOpen()) {
    await advance(id);
  }
}

// The open attendances, the oldest first, or only the one of that id if it is still open
async function findOpen(id = null) {
  const { rows } = await database.query({
    text: `
      SELECT ${COLUMNS} ${FROM}
      WHERE bot_attendances.status = 'open' AND ($1::uuid IS NULL OR bot_attendances.id = $1::uuid)
      ORDER BY bot_attendances.created_at;`,
    values: [id],
  });

  return rows;
}

async function stepsOf(attendanceId) {
  const { rows } = await database.query({
    text: `SELECT ${STEP_COLUMNS} FROM bot_attendance_steps WHERE attendance_id = $1 ORDER BY position;`,
    values: [attendanceId],
  });

  return rows;
}

function factsOf(row, steps) {
  // What the bot saw of the contract when it took it
  const taken = steps.find(({ kind }) => kind === "take")?.result ?? {};

  return {
    steps,
    integrates: row.integrates,
    integratesAfter: taken.integrates_after === true,
    bills: taken.bills === true,
    erpBills: taken.erp_bills === true,
    integrated: row.integrated,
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
    // Picked by the bot, and not handed by a person
    scheduled: row.scheduled,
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
  beatMs,
  request,
  pick,
  overview,
  countWaiting,
  findById,
  decide,
  hasWork,
  work,
  failInterrupted,
};

export default botAttendance;
