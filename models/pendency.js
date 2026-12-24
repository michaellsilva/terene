import { setTimeout as sleep } from "node:timers/promises";
import database from "#infra/database.js";
import {
  InternalServerError,
  ServiceError,
  SourceError,
} from "#infra/errors.js";
import cityCounters from "#models/city-counters.js";
import contractStatus from "#models/contract-status.js";
import reviewRules from "#models/review-rules.js";
import stillness from "#models/stillness.js";

// After a reading saves the contracts, it reads the chat of the ones with a pendência, one at a time,
// and keeps what is still open in each. Two kinds of reviewer write there:
// - the automatic reviewer posts its state as lists (missing, to fix, still to sign) and repeats its
//   request cards field by field at every round: its latest state message stands and its cards are
//   left out;
// - a person opens correction requests and moves them along: the ones still open or in progress stand,
//   and the latest request about a field decides for that field. The field ("Personal data › Marital
//   status") and the reviewer's description ("Attach the birth certificate") are kept.
// Nothing personal is kept: no text of the conversation and no signer's name, and the client's name,
// numbers and e-mails are masked out of the descriptions and of the automatic reviewer's lists.
const STATUSES = contractStatus.list
  .filter((status) => status.withChat)
  .map((status) => status.id);
// The nightly reading also reads the chat of every contract the review bot gives an opinion of: a
// request left open in the chat of a contract back in review has to count. Once a night only, so a
// reading asked for during the day costs the external system what it always did.
const NIGHTLY_STATUSES = [...new Set([...STATUSES, ...reviewRules.statuses])];
// During the day (the launch rounds, a reading asked for on the screen) a chat read this long ago or
// less is not read again while the contract keeps the status it had then: a reviewer's request comes
// with a change of status, almost always. CHAT_KEPT_MINUTES changes it, and 0 reads every chat in every
// reading. The nightly reading goes by how long each contract has been still (nightsApart).
const DEFAULT_CHAT_KEPT_MINUTES = 120;
const CLOSED_REQUESTS = new Set(["resolved", "cancelled"]);
const MAX_BACKOFF_MS = 30_000;
const MAX_FAILURES_IN_A_ROW = 8;
// Short words of names that any sentence also has
const NAME_CONNECTORS = new Set(["DAS", "DOS"]);

const TARGETS = `
  SELECT contracts.id, contracts.source_code, contracts.client_name, contracts.city_code,
    contracts.status, contracts.sent_at, ${stillness.movedAt()} AS moved_at,
    contract_pendencies.last_message, contract_pendencies.read_at, contract_pendencies.error,
    (
      SELECT contract_reviews.verdict FROM contract_reviews
      WHERE contract_reviews.contract_id = contracts.id
      ORDER BY contract_reviews.created_at DESC LIMIT 1
    ) AS opinion
  FROM contracts
  LEFT JOIN contract_pendencies ON contract_pendencies.contract_id = contracts.id
  WHERE contracts.last_reading_id = $1 AND contracts.status = ANY($2::text[])
    AND ($3::text[] IS NULL OR contracts.city_code = ANY($3::text[]))
  ORDER BY contracts.source_code;
`;

// $1 is the reading, null for a refresh of one contract
const SAVE_READ = `
  INSERT INTO contract_pendencies (
    contract_id, reading_id, items, automatic, last_message, read_at, error, checked_at
  )
  VALUES ($2, $1::uuid, $3, $4, $5, now(), NULL, now())
  ON CONFLICT (contract_id) DO UPDATE SET
    reading_id = COALESCE(EXCLUDED.reading_id, contract_pendencies.reading_id),
    items = EXCLUDED.items,
    automatic = EXCLUDED.automatic,
    last_message = EXCLUDED.last_message,
    read_at = EXCLUDED.read_at,
    error = NULL,
    checked_at = EXCLUDED.checked_at
`;

// A refused chat keeps what was seen in it before, with the reason next to it
const SAVE_REFUSAL = `
  INSERT INTO contract_pendencies (contract_id, reading_id, error, checked_at)
  VALUES ($2, $1::uuid, $3, now())
  ON CONFLICT (contract_id) DO UPDATE SET
    reading_id = COALESCE(EXCLUDED.reading_id, contract_pendencies.reading_id),
    error = EXCLUDED.error,
    checked_at = EXCLUDED.checked_at
`;

const INTERRUPTED = {
  name: "InterruptedError",
  message:
    "A leitura do chat dos contratos com pendência parou no meio porque o worker foi desligado ou parado.",
  action:
    "O que já foi lido ficou salvo. Clique em Ler agora para ler os chats de novo.",
};

// The statuses whose chat a reading reads: onTheirWay for the nightly one
function statusesOf({ onTheirWay = false } = {}) {
  return onTheirWay ? NIGHTLY_STATUSES : STATUSES;
}

// How many nights apart the nightly reading reads the chat of a contract. Where the screens show what the
// chat says is open, by how long the contract has been still, its status and its chat; in the other
// statuses a request comes with a change of status, so without one the longest is enough. at: the moment
// of the reading; moved_at: the last change of status up to then.
function nightsApart({ status, sent_at, moved_at, last_message }, at) {
  if (!STATUSES.includes(status)) {
    return stillness.longest();
  }

  const lastWritten = last_message ? new Date(last_message.at) : null;

  return stillness.nightsApart(
    stillness.latest(sent_at, moved_at, lastWritten),
    at,
  );
}

// Whether the contract changed status after its chat was read: whatever the chat said may be answered
function movedSinceRead({ moved_at, read_at }) {
  return moved_at !== null && read_at !== null && moved_at >= read_at;
}

// Whether what the chat said when it was last read still counts at the moment of a reading: the nightly
// round had no reason to read it again yet
function stands(contract, at) {
  return stillness.stands(
    contract.read_at,
    movedSinceRead(contract) ? 1 : nightsApart(contract, at),
    at,
  );
}

// Whether a reading leaves the chat as it was last read
function isKept(candidate, { nightly, at }) {
  if (
    candidate.read_at === null ||
    candidate.error !== null ||
    movedSinceRead(candidate)
  ) {
    return false;
  }

  if (!nightly) {
    return at - candidate.read_at < chatKeptMinutes() * 60_000;
  }

  // The review bot says "Pode aprovar" because nothing is open in the chat: a request it missed there
  // would cost the most, so that one is read every night
  return (
    candidate.opinion !== "approve" &&
    !stillness.isDue({
      sourceCode: candidate.source_code,
      seenAt: candidate.read_at,
      nights: nightsApart(candidate, at),
      at,
    })
  );
}

// Run by the reading right after it saves the contracts, of the cities it read (cityCodes; null is all).
// The nightly one leaves the contracts that have been still for another night, the others leave a chat
// read in the last CHAT_KEPT_MINUTES with the status the contract still has: both take them out of the
// reading's total. The signal stops it between two chats when the worker shuts down; whatever it saved
// until then stays.
async function readChats(
  readingId,
  connection,
  { signal, onTheirWay = false, cityCodes = null, nightly = false } = {},
) {
  let read = 0;
  let failed = 0;
  let kept;

  try {
    const candidates = (
      await database.query({
        text: TARGETS,
        values: [readingId, statusesOf({ onTheirWay }), cityCodes],
      })
    ).rows;
    const at = new Date();
    const { targets = [], left = [] } = Object.groupBy(
      candidates,
      (candidate) => (isKept(candidate, { nightly, at }) ? "left" : "targets"),
    );
    kept = left.length;
    await leaveOut(readingId, left);
    let failuresInARow = 0;

    for (const target of targets) {
      signal?.throwIfAborted();

      // On top of the pause between two requests (infra/source.js), after a refusal, longer with each
      // refusal in a row
      if (failuresInARow > 0) {
        await sleep(
          Math.min(connection.pauseMs * 4 * failuresInARow, MAX_BACKOFF_MS),
          undefined,
          { signal },
        );
      }

      let messages;

      try {
        messages = await connection.readChat(target.source_code);
      } catch (error) {
        if (!(error instanceof SourceError || error instanceof ServiceError)) {
          throw error;
        }

        failed++;
        failuresInARow++;
        await database.query({
          text: `
            WITH saved AS (${SAVE_REFUSAL})
            UPDATE readings
            SET chat_failed = chat_failed + 1, cities = ${cityCounters.raise(cityCounters.cityOfContract("$2"), { chat_failed: 1 })}
            WHERE id = $1;
          `,
          values: [readingId, target.id, error.message],
        });

        if (failuresInARow === MAX_FAILURES_IN_A_ROW) {
          throw new SourceError({
            message: `O sistema de origem recusou ${MAX_FAILURES_IN_A_ROW} consultas de chat seguidas.`,
            action:
              "O que já foi lido ficou salvo. Clique em Ler agora daqui a alguns minutos.",
          });
        }

        continue;
      }

      failuresInARow = 0;
      await database.query({
        text: `
          WITH saved AS (${SAVE_READ})
          UPDATE readings
          SET chat_read = chat_read + 1, cities = ${cityCounters.raise(cityCounters.cityOfContract("$2"), { chat_read: 1 })}
          WHERE id = $1;
        `,
        values: [readingId, target.id, ...summaryValues(messages, target)],
      });
      read++;
    }

    await finish(readingId, null);
    console.log(
      `[worker] reading ${readingId}: ${read} chats read, ${failed} refused${
        kept === 0
          ? ""
          : nightly
            ? `, ${kept} still contracts left for another night`
            : `, ${kept} left as read in the last ${chatKeptMinutes()} minutes with the same status`
      }`,
    );
  } catch (error) {
    if (signal?.aborted) {
      await finish(readingId, INTERRUPTED);
      return;
    }

    const publicError =
      error instanceof SourceError || error instanceof ServiceError
        ? error
        : new InternalServerError({ cause: error });

    console.error(
      `[worker] reading ${readingId}: chats stopped after ${read} read and ${failed} refused: ${publicError.message}`,
      publicError instanceof InternalServerError ? error : "",
    );

    const { name, message, action } = publicError.toJSON();
    await finish(readingId, { name, message, action });
  }
}

function chatKeptMinutes() {
  const value = Number(process.env.CHAT_KEPT_MINUTES);

  return process.env.CHAT_KEPT_MINUTES?.trim() &&
    Number.isSafeInteger(value) &&
    value >= 0
    ? value
    : DEFAULT_CHAT_KEPT_MINUTES;
}

// The chats left as they were come out of the reading's total, in all and city by city
async function leaveOut(readingId, keptOnes) {
  const byCity = Map.groupBy(keptOnes, (candidate) => candidate.city_code);

  for (const [cityCode, ones] of byCity) {
    await database.query({
      text: `
        UPDATE readings
        SET chat_total = chat_total - $3::int,
          cities = ${cityCounters.raise("$2", { chat_total: "(-$3::int)" })}
        WHERE id = $1;
      `,
      values: [readingId, cityCode, ones.length],
    });
  }
}

// One contract on its own, for the refresh button. A refused chat is saved as in a reading; any other
// failure goes up to the refresh.
async function readContract(connection, contract) {
  let messages;

  try {
    messages = await connection.readChat(contract.source_code);
  } catch (error) {
    if (!(error instanceof SourceError || error instanceof ServiceError)) {
      throw error;
    }

    await database.query({
      text: `${SAVE_REFUSAL};`,
      values: [null, contract.id, error.message],
    });
    return;
  }

  await database.query({
    text: `${SAVE_READ};`,
    values: [null, contract.id, ...summaryValues(messages, contract)],
  });
}

function summaryValues(messages, contract) {
  const summary = summarize(messages, { names: [contract.client_name] });

  return [
    JSON.stringify(summary.items),
    summary.automatic && JSON.stringify(summary.automatic),
    summary.lastMessage && JSON.stringify(summary.lastMessage),
  ];
}

// What is still open in one chat, from its messages as the source client hands them over (oldest first)
function summarize(messages, { names = [] } = {}) {
  const mask = (text) => maskNames(text, names);
  const state =
    messages
      .filter((message) => message.from === "automatic" && message.state)
      .at(-1) ?? null;

  const statusOf = new Map();

  for (const message of messages) {
    if (message.statusChange?.request) {
      statusOf.set(message.statusChange.request, message.statusChange.status);
    }
  }

  const requests = new Map();

  for (const message of messages) {
    if (!message.request || (state && message.from === "automatic")) {
      continue;
    }

    const field = normalize(message.request.field);
    const status = statusOf.get(message.code) ?? "open";
    // A field asked again moves to the end, in the order the requests came
    requests.delete(field);

    if (!CLOSED_REQUESTS.has(status)) {
      requests.set(field, { message, status });
    }
  }

  const items = [
    ...(state?.state.items ?? []).map((item) =>
      item.kind === "signature"
        ? {
            kind: "signature",
            role: item.role,
            from: "automatic",
            at: state.sentAt,
          }
        : {
            kind: item.kind,
            text: mask(item.text),
            from: "automatic",
            at: state.sentAt,
          },
    ),
    ...[...requests.values()].map(({ message, status }) => ({
      kind: "request",
      field: mask(message.request.field) || null,
      description: meaningful(mask(message.request.description)),
      status: status === "in_progress" ? "in_progress" : "open",
      from: message.from,
      at: message.sentAt,
    })),
  ];

  const last = messages.at(-1);

  return {
    items,
    automatic: state && { at: state.sentAt, clear: state.state.clear },
    lastMessage: last ? { from: last.from, at: last.sentAt } : null,
  };
}

// The client's name out of a text written about the client: each word of the name becomes "[nome]"
function maskNames(text, names) {
  if (!text) {
    return text ?? null;
  }

  const words = new Set(
    names
      .filter(Boolean)
      .flatMap((name) => normalize(name).split(/[^A-Z]+/))
      .filter((word) => word.length >= 3 && !NAME_CONNECTORS.has(word)),
  );

  if (words.size === 0) {
    return text;
  }

  return text
    .replace(/\p{L}+/gu, (word) =>
      words.has(normalize(word)) ? "[nome]" : word,
    )
    .replace(/\[nome\](?:\s+(?:(?:d[aeo]s?|e)\s+)?\[nome\])+/giu, "[nome]");
}

// A description that was only a date, a number or the client's name says nothing once masked
function meaningful(text) {
  const words = String(text ?? "").replace(/\[(?:nome|número|e-mail)\]/gu, "");
  return /\p{L}/u.test(words) ? text : null;
}

function normalize(text) {
  return String(text ?? "")
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase();
}

async function finish(readingId, error) {
  await database.query({
    text: "UPDATE readings SET chat_finished_at = now(), chat_error = $2 WHERE id = $1;",
    values: [readingId, error && JSON.stringify(error)],
  });
}

// Chats a reading was reading when the worker stopped would look unfinished forever
async function failInterrupted() {
  await database.query({
    text: "UPDATE readings SET chat_finished_at = now(), chat_error = $1 WHERE chat_total IS NOT NULL AND chat_finished_at IS NULL;",
    values: [JSON.stringify(INTERRUPTED)],
  });
}

const pendency = {
  // The statuses where the screens show what the chat says is open
  statuses: STATUSES,
  statusesOf,
  stands,
  readChats,
  readContract,
  summarize,
  failInterrupted,
};

export default pendency;
