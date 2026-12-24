import database from "#infra/database.js";
import { ValidationError } from "#infra/errors.js";
import auditRules from "#models/audit-rules.js";
import authorization from "#models/authorization.js";
import contract from "#models/contract.js";
import contractStatus from "#models/contract-status.js";
import pendency from "#models/pendency.js";
import readingPosition from "#models/reading-position.js";
import reviewRules from "#models/review-rules.js";
import signature from "#models/signature.js";
import stillness from "#models/stillness.js";

// The review bot's opinion of each contract still on its way (models/review-rules.js), from what the
// app already keeps: what the audit found in the registration, what the chat says is open and where
// the signatures stand. Nothing is read from the external system here.
//
// The opinions are also kept as they change, without being shown to the reviewers ("shadow"): later
// the app sets what the bot said next to what the reviewers did with the same contract.
const OPEN_STATUSES = reviewRules.statuses;
const APPROVED_STATUSES = auditRules.scopes.find(
  ({ id }) => id === "approved",
).statuses;
const DEFAULT_VERDICT = reviewRules.defaultVerdict;
const ALL_VERDICTS = reviewRules.allVerdicts;
const RULES = String(reviewRules.version);

const LATEST_READING =
  "SELECT id, finished_at, cities FROM readings WHERE status = 'done' ORDER BY finished_at DESC LIMIT 1;";

// $1 is the reading, $2 the statuses, $3 the cities and $4 the contracts, each null for all of them.
// moved_at is the last change of status up to the reading ($5): what changed after it is for the next one.
const OPEN_CONTRACTS = `
  SELECT
    contracts.id, contracts.source_code, contracts.city_name, contracts.development,
    contracts.identifier, contracts.broker, contracts.reviewer, contracts.status, contracts.sent_at,
    ${stillness.movedAt({ until: "$5::timestamptz" })} AS moved_at,
    contract_audits.verdict AS audit_verdict, contract_audits.findings, contract_audits.facts,
    contract_audits.audited_at,
    contract_signatures.state AS signature_state,
    contract_signatures.checked_at AS signature_checked_at,
    contract_signatures.changed_at AS signature_changed_at,
    contract_pendencies.items AS pendency_items, contract_pendencies.last_message,
    contract_pendencies.read_at AS chat_read_at
  FROM contracts
  LEFT JOIN contract_audits ON contract_audits.contract_id = contracts.id
  LEFT JOIN contract_signatures ON contract_signatures.contract_id = contracts.id
  LEFT JOIN contract_pendencies ON contract_pendencies.contract_id = contracts.id
  WHERE contracts.last_reading_id = $1 AND contracts.status = ANY($2::text[])
    AND ($3::text[] IS NULL OR contracts.city_code = ANY($3::text[]))
    AND ($4::uuid[] IS NULL OR contracts.id = ANY($4::uuid[]));
`;

// Keeps an opinion only when it is not the one the bot gave of the contract the last time: the same
// one again just moves seen_at. $1 is the opinions and $2 the version of the rules.
const KEEP = `
  WITH given AS (
    SELECT * FROM jsonb_to_recordset($1::jsonb)
      AS given(contract_id uuid, verdict text, reasons jsonb, contract_status text)
  ), latest AS (
    SELECT DISTINCT ON (contract_id) id, contract_id, verdict, reasons, contract_status, rules
    FROM contract_reviews
    WHERE contract_id IN (SELECT contract_id FROM given)
    ORDER BY contract_id, created_at DESC
  ), same AS (
    UPDATE contract_reviews SET seen_at = now()
    FROM latest
    JOIN given USING (contract_id)
    WHERE contract_reviews.id = latest.id
      AND latest.verdict = given.verdict
      AND latest.reasons = given.reasons
      AND latest.contract_status = given.contract_status
      AND latest.rules = $2
    RETURNING contract_reviews.contract_id
  )
  INSERT INTO contract_reviews (contract_id, verdict, reasons, contract_status, rules)
  SELECT contract_id, verdict, reasons, contract_status, $2 FROM given
  WHERE contract_id NOT IN (SELECT contract_id FROM same)
  RETURNING id;
`;

// The reasons that say a reviewer's request about a subject is in the chat, open or looking answered
const ASKED = new Set(["request", "answered", "new_file"]);
// Up to version 2 of the rules the chat counted only in the statuses "withChat": an opinion of a
// contract in another status said nothing of the chat, without a reason to tell
const CHAT_IN_EVERY_STATUS = 3;

// The contracts of the latest reading that the bot gave an opinion of, with every opinion and how they
// are now. $1 is the reading, $2 the cities or null.
const HISTORY = `
  SELECT
    contracts.city_name, contracts.development, contracts.status,
    jsonb_agg(
      jsonb_build_object(
        'verdict', contract_reviews.verdict, 'reasons', contract_reviews.reasons,
        'status', contract_reviews.contract_status, 'rules', contract_reviews.rules
      )
      ORDER BY contract_reviews.created_at
    ) AS opinions,
    min(contract_reviews.created_at) AS since
  FROM contract_reviews
  JOIN contracts ON contracts.id = contract_reviews.contract_id
  WHERE contracts.last_reading_id = $1
    AND ($2::text[] IS NULL OR contracts.city_code = ANY($2::text[]))
  GROUP BY contracts.id;
`;

// The contracts on their way with the bot's opinion of each, of one city and development or of all
// the cities the user sees, with one opinion or all. With each contract goes what the team needs to
// find it (block and lot, broker and attendant), never the client.
async function listLatest({
  user,
  city = null,
  development = null,
  verdict = DEFAULT_VERDICT,
} = {}) {
  if (
    verdict !== ALL_VERDICTS &&
    !reviewRules.verdicts.some((candidate) => candidate.id === verdict)
  ) {
    throw new ValidationError({
      message: `Parecer desconhecido: use "${ALL_VERDICTS}", ${reviewRules.verdicts.map(({ id }) => `"${id}"`).join(", ")}.`,
    });
  }

  const reading = await findLatestReading();
  const cities = authorization.visibleCities(user);
  const [open, history] = reading
    ? await Promise.all([
        database.query({
          text: OPEN_CONTRACTS,
          values: [
            reading.id,
            OPEN_STATUSES,
            cities,
            null,
            reading.finished_at,
          ],
        }),
        database.query({ text: HISTORY, values: [reading.id, cities] }),
      ])
    : [{ rows: [] }, { rows: [] }];
  const place = contract.narrow(
    open.rows.map((row) => toContract(row, reading)),
    {
      city,
      development,
    },
  );
  const shown =
    verdict === ALL_VERDICTS
      ? place.contracts
      : place.contracts.filter((row) => row.verdict === verdict);

  return {
    latestReading: reading && {
      id: reading.id,
      finished_at: reading.finished_at.toISOString(),
      // When the contracts shown were read: of the city chosen, or the oldest time of the user's cities
      position_at: readingPosition.positionOf(reading, (item) =>
        place.city
          ? item.name === place.city
          : authorization.canSeeCity(user, item.code),
      ),
    },
    cities: place.cities,
    city: place.city,
    developments: place.developments,
    development: place.development,
    verdict,
    verdict_counts: {
      [ALL_VERDICTS]: place.contracts.length,
      ...Object.fromEntries(
        reviewRules.verdicts.map(({ id }) => [
          id,
          place.contracts.filter((row) => row.verdict === id).length,
        ]),
      ),
    },
    shadow: summarizeShadow(
      history.rows.filter(
        (row) =>
          (place.city === null || row.city_name === place.city) &&
          (place.development === null || row.development === place.development),
      ),
    ),
    contracts: shown.sort(contract.byUnit),
  };
}

// The bot's opinion of one contract on its way, from what the app keeps now, with when its
// registration was last audited: for the contract's menu of actions, which reads the chat and the
// signature again when it opens. null when the contract is not on its way in the latest reading.
async function ofContract(contractId) {
  const reading = await findLatestReading();

  if (!reading) {
    return null;
  }

  const { rows } = await database.query({
    text: OPEN_CONTRACTS,
    values: [
      reading.id,
      OPEN_STATUSES,
      null,
      [contractId],
      reading.finished_at,
    ],
  });

  if (rows.length === 0) {
    return null;
  }

  const [row] = rows;

  return {
    ...opinionOf(row, reading),
    audited_at: row.audited_at?.toISOString() ?? null,
  };
}

// Run by the worker after the signature sweep of the nightly round and of each launch round, with the
// chats and the signatures just read: keeps the opinion of every contract on its way, of all the cities.
// A failure here does not fail the job.
async function recordAll() {
  try {
    const { given, kept } = await record();
    console.log(
      `[worker] review opinions: ${given} given, ${kept} new or changed`,
    );
  } catch (error) {
    console.error("[worker] the review opinions were not kept:", error);
  }
}

// The opinion of every contract on its way, or only of contractIds: the review bot's queue
// (models/bot-review.js) keeps the opinion of each contract someone sent it as soon as it is read
async function record({ contractIds = null } = {}) {
  const reading = await findLatestReading();

  if (!reading) {
    return { given: 0, kept: 0 };
  }

  const { rows } = await database.query({
    text: OPEN_CONTRACTS,
    values: [reading.id, OPEN_STATUSES, null, contractIds, reading.finished_at],
  });

  if (rows.length === 0) {
    return { given: 0, kept: 0 };
  }

  const kept = await database.query({
    text: KEEP,
    values: [
      JSON.stringify(
        rows.map((row) => ({
          contract_id: row.id,
          contract_status: row.status,
          ...opinionOf(row, reading),
        })),
      ),
      RULES,
    ],
  });

  return { given: rows.length, kept: kept.rowCount };
}

function opinionOf(row, reading) {
  return reviewRules.opine({
    audit: row.audit_verdict && {
      verdict: row.audit_verdict,
      findings: row.findings ?? [],
      facts: row.facts,
      audited_at: row.audited_at.toISOString(),
    },
    items: chatStands(row, reading) ? row.pendency_items : null,
    signature: signature.stands(
      {
        ...row,
        state: row.signature_state,
        checked_at: row.signature_checked_at,
        changed_at: row.signature_changed_at,
      },
      reading.finished_at,
    )
      ? row.signature_state
      : null,
  });
}

// The nightly round reads the chat and the signatures of a contract every night while it moves, and less
// often once it is still (models/stillness.js). What it had no reason to read again counts; read longer
// ago than that, a night was missed, and the bot says it does not know instead of answering from what the
// contract was days ago.
function chatStands(row, reading) {
  return pendency.stands(
    { ...row, read_at: row.chat_read_at },
    reading.finished_at,
  );
}

function toContract(row, reading) {
  return {
    source_code: Number(row.source_code),
    city: row.city_name,
    development: row.development,
    identifier: row.identifier,
    ...contract.unitOf(row.identifier),
    broker: row.broker,
    reviewer: row.reviewer,
    status: row.status,
    sent_at: row.sent_at.toISOString(),
    ...opinionOf(row, reading),
    audited_at: row.audited_at?.toISOString() ?? null,
    // Who wrote last in the chat, and when: after the broker, it is the reviewer's turn
    last_message: chatStands(row, reading) ? row.last_message : null,
  };
}

// What became of the contracts the bot gave an opinion of: { since, verdicts: [{ verdict, approved,
// turned_pendency, decided }] }, or null before the first opinion was kept. approved: contracts approved
// since, by the last opinion the bot had of each; turned_pendency: contracts the bot had this opinion of
// and where a reviewer later asked for something that was not in the chat then, which for "approve" is
// the mistake that costs most; decided: the contracts in one or the other, each once, the ones the share
// of mistakes is of. What the bot itself came to see later (an audit that ran, a chat it
// had not read) is not a reviewer disagreeing.
function summarizeShadow(history) {
  if (history.length === 0) {
    return null;
  }

  const verdicts = reviewRules.verdicts.map(({ id }) => ({
    verdict: id,
    approved: 0,
    turned_pendency: 0,
    decided: 0,
  }));
  const byId = new Map(verdicts.map((counts) => [counts.verdict, counts]));

  for (const row of history) {
    const decided = new Set();

    if (APPROVED_STATUSES.includes(row.status)) {
      const last = byId.get(row.opinions.at(-1).verdict);

      if (last) {
        last.approved++;
        decided.add(last);
      }
    }

    const turned = new Set(
      row.opinions
        .filter(
          ({ verdict }, index) =>
            verdict !== "pendency" && wasAskedLater(row.opinions, index),
        )
        .map(({ verdict }) => verdict),
    );

    for (const verdict of turned) {
      const counts = byId.get(verdict);

      if (counts) {
        counts.turned_pendency++;
        decided.add(counts);
      }
    }

    for (const counts of decided) {
      counts.decided++;
    }
  }

  return {
    since: history
      .map((row) => row.since)
      .sort((first, second) => first - second)[0]
      .toISOString(),
    verdicts,
  };
}

// After the opinion at index, a reviewer asked for something about a subject that was not in the chat
// when the bot gave it. An opinion given without the chat read cannot tell.
function wasAskedLater(opinions, index) {
  const askedOf = ({ reasons }) =>
    reasons.filter(({ kind }) => ASKED.has(kind)).map(({ subject }) => subject);

  if (!knewTheChat(opinions[index])) {
    return false;
  }

  const known = new Set(askedOf(opinions[index]));

  return opinions
    .slice(index + 1)
    .some((later) => askedOf(later).some((subject) => !known.has(subject)));
}

function knewTheChat({ reasons, status, rules }) {
  return (
    !reasons.some(({ kind }) => kind === "chat_unread") &&
    (contractStatus.find(status).withChat === true ||
      !(Number(rules) < CHAT_IN_EVERY_STATUS))
  );
}

async function findLatestReading() {
  const result = await database.query(LATEST_READING);
  return result.rows[0] ?? null;
}

const review = {
  listLatest,
  ofContract,
  record,
  recordAll,
};

export default review;
