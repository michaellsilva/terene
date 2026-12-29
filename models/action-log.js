import database from "#infra/database.js";
import { ValidationError } from "#infra/errors.js";
import authorization from "#models/authorization.js";
import botAttendanceRules from "#models/bot-attendance-rules.js";
import calendar from "#models/calendar.js";
import contract from "#models/contract.js";
import contractActionRules from "#models/contract-action-rules.js";

// What the Terene asked the source system to change in one day of Brasília, in one list: the actions of
// a contract's menu (models/contract-action.js), the ones of a distribution (models/distribution.js) and
// the steps of the bot's attendance that write (models/bot-attendance.js). It only reads Terene's own
// tables: nothing here goes to the source system. With each entry goes what the team needs to find the
// contract (code, block and lot, city and development), never the client nor the words written in the
// chat.
const TIME_ZONE = "America/Sao_Paulo";
const DAY = /^\d{4}-\d{2}-\d{2}$/;

const ORIGINS = ["menu", "distribution", "bot"];
// What needs a look comes first: a failure, and a write the reading after it did not confirm
const OUTCOMES = ["failed", "unconfirmed", "running", "refused", "done"];
const NEEDS_A_LOOK = new Set(["failed", "unconfirmed"]);
const ON_ITS_WAY = new Set(["queued", "running", "waiting"]);

// The steps of the bot that change the source system. The ones the bot does by itself only read it.
const WRITING_STEPS = botAttendanceRules.steps
  .filter(({ write, auto }) => write && !auto)
  .map(({ id }) => id);
const KINDS = [
  ...new Set([
    ...contractActionRules.actions.map(({ id }) => id),
    ...WRITING_STEPS,
  ]),
];

// The day starts and ends in Brasília. $1: the day; $2: the cities the account sees, null for all.
const IN_DAY = (moment) => `
  ${moment} >= ($1::date::timestamp AT TIME ZONE '${TIME_ZONE}')
  AND ${moment} < (($1::date + 1)::timestamp AT TIME ZONE '${TIME_ZONE}')
  AND ($2::text[] IS NULL OR contracts.city_code = ANY($2::text[]))
`;

const CONTRACT_COLUMNS = `
  contracts.source_code, contracts.identifier, contracts.city_name, contracts.development
`;

// An action counts on the day it was asked for
const ACTIONS = `
  SELECT contract_actions.id, contract_actions.action AS kind, contract_actions.status,
    contract_actions.distribution_id IS NOT NULL AS distributed,
    contract_actions.created_at AS at, contract_actions.written_at, contract_actions.finished_at,
    contract_actions.status_before, contract_actions.status_after,
    contract_actions.signature_before, contract_actions.signature_after,
    contract_actions.assignee_name, contract_actions.error,
    users.username, ${CONTRACT_COLUMNS}
  FROM contract_actions
  JOIN contracts ON contracts.id = contract_actions.contract_id
  LEFT JOIN users ON users.id = contract_actions.requested_by
  WHERE ${IN_DAY("contract_actions.created_at")};
`;

// A step of the bot counts on the day a person gave the go-ahead, and only when it got to write or
// ended trying: one left out, or that found nothing to change, asked the source system for nothing.
// $3: the kinds of step that write.
const STEPS = `
  SELECT steps.id, steps.kind, steps.status,
    COALESCE(steps.decided_at, steps.created_at) AS at, steps.written_at, steps.finished_at,
    steps.result->>'status_after' AS status_after,
    steps.result->>'signature_after' AS signature_after,
    steps.error, users.username, ${CONTRACT_COLUMNS}
  FROM bot_attendance_steps steps
  JOIN bot_attendances ON bot_attendances.id = steps.attendance_id
  JOIN contracts ON contracts.id = bot_attendances.contract_id
  LEFT JOIN users ON users.id = steps.decided_by
  WHERE steps.kind = ANY($3::text[])
    AND (steps.written_at IS NOT NULL OR steps.status IN ('failed', 'refused'))
    AND ${IN_DAY("COALESCE(steps.decided_at, steps.created_at)")};
`;

// The entries of a day (today without one) in the cities the user sees, with the chips to choose the
// place and how many there are of each origin and of each outcome. What failed or was not confirmed
// comes first, then the newest. Whom a contract was directed to goes only to who sees the attendants:
// for anyone else the field is not there at all.
async function list({
  user,
  day = calendar.dayOf(Date.now()),
  city = null,
  development = null,
  origin = null,
  kind = null,
  outcome = null,
} = {}) {
  if (!isDay(day)) {
    throw new ValidationError({
      message: "Informe o dia em day, no formato AAAA-MM-DD.",
      action: "Envie, por exemplo, ?day=2026-12-01.",
    });
  }

  assertKnown(origin, ORIGINS, "Origem desconhecida");
  assertKnown(kind, KINDS, "Ação desconhecida");
  assertKnown(outcome, OUTCOMES, "Resultado desconhecido");

  const cities = authorization.visibleCities(user);
  const seesReviewers = authorization.canSeeReviewers(user);
  const [actions, steps] = await Promise.all([
    database.query({ text: ACTIONS, values: [day, cities] }),
    database.query({ text: STEPS, values: [day, cities, WRITING_STEPS] }),
  ]);
  const place = contract.narrow(
    [
      ...actions.rows.map((row) =>
        toEntry(row, row.distributed ? "distribution" : "menu", seesReviewers),
      ),
      ...steps.rows.map((row) => toEntry(row, "bot", seesReviewers)),
    ],
    { city, development },
  );
  const inPlace = place.contracts;
  const ofKind = kind
    ? inPlace.filter((entry) => entry.kind === kind)
    : inPlace;
  const ofOrigin = origin
    ? ofKind.filter((entry) => entry.origin === origin)
    : ofKind;
  const ofOutcome = outcome
    ? ofKind.filter((entry) => entry.outcome === outcome)
    : ofKind;

  return {
    day,
    today: calendar.dayOf(Date.now()),
    cities: place.cities,
    city: place.city,
    developments: place.developments,
    development: place.development,
    origin,
    kind,
    outcome,
    // Of the place, whatever the filters
    total: inPlace.length,
    needs_look: inPlace.filter((entry) => NEEDS_A_LOOK.has(entry.outcome))
      .length,
    // Each filter counts what the other one leaves
    origin_counts: countBy(ORIGINS, ofOutcome, (entry) => entry.origin),
    outcome_counts: countBy(OUTCOMES, ofOrigin, (entry) => entry.outcome),
    entries: ofOrigin
      .filter((entry) => !outcome || entry.outcome === outcome)
      .sort(byAttentionThenNewest),
  };
}

function toEntry(row, origin, seesReviewers) {
  const outcome = outcomeOf(row);

  return {
    id: row.id,
    origin,
    kind: row.kind,
    at: row.at.toISOString(),
    // Who asked for it, or gave the bot the go-ahead: null once the account is gone
    requested_by: row.username ?? null,
    source_code: Number(row.source_code),
    identifier: row.identifier,
    city: row.city_name,
    development: row.development,
    ...(seesReviewers && { assignee: row.assignee_name ?? null }),
    status_before: row.status_before ?? null,
    status_after: row.status_after ?? null,
    signature_before: row.signature_before ?? null,
    signature_after: row.signature_after ?? null,
    outcome,
    written_at: row.written_at?.toISOString() ?? null,
    finished_at: row.finished_at?.toISOString() ?? null,
    // What to tell the person when it did not go through
    error:
      outcome !== "done" && row.error
        ? { message: row.error.message, action: row.error.action ?? null }
        : null,
  };
}

// "unconfirmed": the write went out (written_at) and the action did not end done, so the source system
// may or may not have changed
function outcomeOf({ status, written_at: writtenAt }) {
  if (status === "done") {
    return "done";
  }

  if (ON_ITS_WAY.has(status)) {
    return "running";
  }

  if (writtenAt) {
    return "unconfirmed";
  }

  return status === "refused" ? "refused" : "failed";
}

function byAttentionThenNewest(first, second) {
  return (
    Number(NEEDS_A_LOOK.has(second.outcome)) -
      Number(NEEDS_A_LOOK.has(first.outcome)) ||
    second.at.localeCompare(first.at) ||
    second.source_code - first.source_code
  );
}

// A real day of the calendar, as "2026-12-01"
function isDay(value) {
  if (typeof value !== "string" || !DAY.test(value)) {
    return false;
  }

  const date = new Date(`${value}T00:00:00Z`);

  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

function assertKnown(value, known, message) {
  if (value !== null && !known.includes(value)) {
    throw new ValidationError({
      message: `${message}: use ${known.map((id) => `"${id}"`).join(", ")}.`,
    });
  }
}

// How many entries each id has, every id there
function countBy(ids, entries, idOf) {
  return Object.fromEntries(
    ids.map((id) => [id, entries.filter((entry) => idOf(entry) === id).length]),
  );
}

const actionLog = {
  list,
};

export default actionLog;
