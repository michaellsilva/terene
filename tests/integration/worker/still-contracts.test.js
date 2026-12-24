import retry from "async-retry";
import database from "#infra/database.js";
import fakeSource from "#tests/fake-source.js";
import orchestrator from "#tests/orchestrator.js";

const {
  STATUS,
  REQUEST,
  SIGNATURE,
  sourceContract,
  sourcePerson,
  sourceProposal,
  signersOf,
  chatText,
} = fakeSource;
const DAY_MS = 24 * 60 * 60 * 1000;
const KEPT = "[worker] review opinions:";
// Seven codes in a row: whatever the day, one of them has its night every seven, every three and every
// two nights
const SEVEN = [1, 2, 3, 4, 5, 6, 7];

let source;
let worker;

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
  source = await fakeSource.start();
  // The rule of production, which .env.test turns off
  worker = await orchestrator.startWorker({
    env: { STILL_CONTRACT_NIGHTS: "" },
  });
});

afterAll(async () => {
  await orchestrator.stopWorker(worker);
  await source.close();
});

beforeEach(async () => {
  source.reset();
  await database.query(
    "TRUNCATE readings, contracts, contract_integrations, contract_status_changes, sheet_syncs, signature_sweeps, contract_signatures, contract_pendencies, contract_refreshes, contract_actions, audit_runs, contract_audits, contract_reviews, bot_reviews, review_feedback, source_usage, bot_attendances, bot_attendance_steps;",
  );
});

// A moment so many days ago as the external system writes it: without offset, in its time zone
function daysAgo(days) {
  const moment = new Date(Date.now() - days * DAY_MS)
    .toLocaleString("sv-SE", { timeZone: "America/Sao_Paulo" })
    .replace(" ", "T");

  return `${moment}.000`;
}

function sentDaysAgo(days, id, status = STATUS.pending) {
  return sourceContract(id, { sentAt: daysAgo(days), review: { status } });
}

// An open request for each contract, signed by the broker and waiting for the buyer
function openRequests(ids, numberOf = (id) => 100 + id) {
  source.setProposals(
    ids.map((id) => sourceProposal(id, [[numberOf(id), REQUEST.open]])),
  );

  for (const id of ids) {
    source.setSignatures(
      numberOf(id),
      signersOf({ broker: SIGNATURE.signed, buyer: SIGNATURE.waiting }),
    );
  }
}

// What the worker does at 3:00: the list, the chats, the signatures, the registrations and, last, the
// review bot's opinions. Gives what it asked the external system for.
async function nightlyRound() {
  const timesKept = () => worker.readOutput().split(KEPT).length - 1;
  const keptBefore = timesKept();
  source.state.chatRequests.length = 0;
  source.state.detailRequests.length = 0;
  source.state.peopleSearches.length = 0;

  await orchestrator.sendNightlyJob();
  await retry(() => {
    if (timesKept() === keptBefore) {
      throw new Error("The nightly round is not over yet");
    }
  }, orchestrator.waitingFor(60));

  return {
    chats: source.state.chatRequests.toSorted(byNumber),
    details: source.state.detailRequests.toSorted(byNumber),
    clients: source.state.peopleSearches
      .filter(({ seller }) => seller !== "")
      .map(({ name }) => Number(name.replace("Cliente ", "")))
      .sort(byNumber),
  };
}

function byNumber(first, second) {
  return first - second;
}

// As if everything the rounds saw so far had been so many nights earlier
async function nightsLater(nights) {
  for (const [table, columns] of [
    ["contract_pendencies", ["read_at"]],
    ["contract_signatures", ["checked_at", "changed_at"]],
    ["contract_audits", ["audited_at", "checked_at"]],
    ["contract_status_changes", ["seen_at"]],
  ]) {
    await database.query({
      text: `UPDATE ${table} SET ${columns
        .map((column) => `${column} = ${column} - $1 * interval '1 day'`)
        .join(", ")};`,
      values: [nights],
    });
  }
}

// The app only knows a request from the night it first saw it: as if it had been there from the start
async function requestsAsOldAsTheContracts() {
  await database.query(`
    UPDATE contract_signatures SET changed_at = contracts.sent_at
    FROM contracts
    WHERE contracts.id = contract_signatures.contract_id;
  `);
}

async function signatureOf(code) {
  const { rows } = await database.query({
    text: `
      SELECT contract_signatures.* FROM contract_signatures
      JOIN contracts ON contracts.id = contract_signatures.contract_id
      WHERE contracts.source_code = $1;
    `,
    values: [code],
  });
  return rows[0];
}

describe("Worker process", () => {
  describe("The nightly round and the contracts that have been still", () => {
    test("Looks at the ones still for days once every so many nights, each on its own night", async () => {
      const contracts = [
        ...SEVEN.map((id) => sentDaysAgo(40, id)),
        ...[8, 9, 10].map((id) => sentDaysAgo(16, id)),
        ...[11, 12].map((id) => sentDaysAgo(5, id)),
        sentDaysAgo(1, 13),
      ];
      const ids = contracts.map(({ id }) => id);
      source.setContracts(contracts);
      openRequests(ids);
      // A request the external system never shows waits for its night like the others
      source.failDetail(103);

      const first = await nightlyRound();

      // Never seen before: all of them
      expect(first.chats).toEqual(ids);
      expect(first.details).toEqual(ids.map((id) => 100 + id));

      await nightsLater(1);
      await requestsAsOldAsTheContracts();
      const second = await nightlyRound();
      const ofGroup = (from, to) =>
        second.chats.filter((id) => id >= from && id <= to).length;

      // One of the seven still for weeks, one of three, one of two, and the one sent yesterday
      expect([
        ofGroup(1, 7),
        ofGroup(8, 10),
        ofGroup(11, 12),
        ofGroup(13, 13),
      ]).toEqual([1, 1, 1, 1]);
      expect(second.details).toEqual(second.chats.map((id) => 100 + id));

      const { rows } = await database.query(
        "SELECT chat_total, chat_read, contract_count FROM readings ORDER BY created_at DESC LIMIT 1;",
      );
      expect(rows).toEqual([
        { chat_total: 4, chat_read: 4, contract_count: 13 },
      ]);
      expect(worker.readOutput()).toContain(
        "4 chats read, 0 refused, 9 still contracts left for another night",
      );
      expect(worker.readOutput()).toContain(
        "9 still ones left for another night",
      );
    });

    test("Looks again at once when something is new, was refused or missed its night", async () => {
      const contracts = SEVEN.map((id) => sentDaysAgo(40, id));
      // Sent long ago too, with a message of yesterday in the chat
      const talking = sentDaysAgo(40, 8);
      source.setContracts([...contracts, talking]);
      openRequests(SEVEN);
      source.setChat(8, [chatText(801, daysAgo(1), { body: "Já corrigi" })]);
      await nightlyRound();
      await nightsLater(1);
      await requestsAsOldAsTheContracts();

      const second = await nightlyRound();
      const [onItsNight] = second.chats;

      expect(second.chats).toEqual([onItsNight, 8]);

      const [moved, refused, missed, signedAgain] = SEVEN.filter(
        (id) => id !== onItsNight,
      );
      await nightsLater(1);
      await requestsAsOldAsTheContracts();
      await database.query({
        text: "UPDATE contract_pendencies SET error = 'O chat não respondeu' WHERE contract_id = (SELECT id FROM contracts WHERE source_code = $1);",
        values: [refused],
      });
      await database.query({
        text: "UPDATE contract_signatures SET error = 'A assinatura não respondeu' WHERE contract_id = (SELECT id FROM contracts WHERE source_code = $1);",
        values: [refused],
      });

      for (const [table, column] of [
        ["contract_pendencies", "read_at"],
        ["contract_signatures", "checked_at"],
      ]) {
        await database.query({
          text: `UPDATE ${table} SET ${column} = ${column} - interval '6 days' WHERE contract_id = (SELECT id FROM contracts WHERE source_code = $1);`,
          values: [missed],
        });
      }

      source.setContracts([
        ...contracts.map((contract) =>
          contract.id === moved
            ? { ...contract, review: { status: STATUS.approvedWithPending } }
            : contract,
        ),
        talking,
      ]);
      // One of the contracts was sent to be signed again
      openRequests(SEVEN, (id) => (id === signedAgain ? 200 : 100) + id);

      const third = await nightlyRound();

      expect(third.chats).toEqual(
        [onItsNight, moved, refused, missed, 8].sort(byNumber),
      );
      expect(third.details).toEqual(
        [
          ...[onItsNight, moved, refused, missed].map((id) => 100 + id),
          200 + signedAgain,
        ].sort(byNumber),
      );
    });

    test("Reads the chat of a contract in review again when its status changes, on its night, or while the bot says it may be approved", async () => {
      const contracts = [...SEVEN, 8].map((id) =>
        sentDaysAgo(1, id, STATUS.inReview),
      );
      source.setContracts(contracts);
      openRequests(SEVEN);
      // Nothing to fix in the registration of 8, and everyone signed it
      source.setPeople([sourcePerson(8)]);
      source.setProposals([
        ...source.state.proposals,
        sourceProposal(8, [[108, REQUEST.done]]),
      ]);
      expect((await nightlyRound()).chats).toEqual([...SEVEN, 8]);

      await nightsLater(1);
      const second = await nightlyRound();
      const [onItsNight] = second.chats;

      expect(second.chats).toEqual([onItsNight, 8]);
      // The signatures of a contract sent yesterday are looked at every night
      expect(second.details).toEqual(SEVEN.map((id) => 100 + id));

      const sentBack = SEVEN.find((id) => id !== onItsNight);
      await nightsLater(1);
      source.setContracts(
        contracts.map((contract) =>
          contract.id === sentBack
            ? { ...contract, review: { status: STATUS.awaiting } }
            : contract,
        ),
      );

      expect((await nightlyRound()).chats).toEqual(
        [onItsNight, sentBack, 8].sort(byNumber),
      );
    });

    test("Keeps since when the signatures are as they are, and reads them all when someone asks", async () => {
      source.setContracts(SEVEN.map((id) => sentDaysAgo(40, id)));
      openRequests(SEVEN);
      await nightlyRound();
      await nightsLater(1);
      await requestsAsOldAsTheContracts();
      const before = await signatureOf(1);

      // The buyer of 2 signs
      source.setSignatures(
        102,
        signersOf({ broker: SIGNATURE.signed, buyer: SIGNATURE.signed }),
      );
      source.state.detailRequests.length = 0;
      const { id } = await orchestrator.requestSignatureSweep();
      await orchestrator.waitForSignatureSweep(id);

      expect(source.state.detailRequests.toSorted(byNumber)).toEqual(
        SEVEN.map((code) => 100 + code),
      );

      const same = await signatureOf(1);
      const signed = await signatureOf(2);

      expect(same.state).toBe("missing_buyer");
      expect(same.checked_at.getTime()).toBeGreaterThan(
        before.checked_at.getTime(),
      );
      expect(same.changed_at).toEqual(before.changed_at);
      expect(signed.state).toBe("company_only");
      expect(signed.changed_at).toEqual(signed.checked_at);
    });

    test("Reads again only the registrations the broker did something about, and the rest on their week", async () => {
      const blank = (id) => sourcePerson(id, { mother: "" });
      const contracts = SEVEN.map((id) => sentDaysAgo(1, id));
      const others = [
        // With nothing to fix: on its way, and approved
        sentDaysAgo(1, 8, STATUS.inReview),
        sentDaysAgo(1, 9, STATUS.approved),
      ];
      source.setContracts([...contracts, ...others]);
      source.setPeople([...SEVEN.map(blank), sourcePerson(8), sourcePerson(9)]);

      expect((await nightlyRound()).clients).toEqual([...SEVEN, 8, 9]);

      await nightsLater(1);
      const second = await nightlyRound();
      const [onItsNight] = second.clients;

      expect(second.clients).toEqual([onItsNight]);

      // One broker answers in the chat, another sends the contract back, and a third fixes the
      // registration without a word
      const [answered, sentBack, silent] = SEVEN.filter(
        (id) => id !== onItsNight,
      );
      await nightsLater(1);
      source.setChat(answered, [
        chatText(701, daysAgo(0.1), { body: "Já corrigi" }),
      ]);
      source.setContracts([
        ...contracts.map((contract) =>
          contract.id === sentBack
            ? { ...contract, review: { status: STATUS.awaiting } }
            : contract,
        ),
        ...others,
      ]);
      const fixed = [answered, sentBack, silent];
      source.setPeople([
        ...SEVEN.map((id) =>
          fixed.includes(id) ? sourcePerson(id) : blank(id),
        ),
        sourcePerson(8),
        sourcePerson(9),
      ]);

      expect((await nightlyRound()).clients).toEqual(
        [onItsNight, answered, sentBack].sort(byNumber),
      );

      const { rows } = await database.query({
        text: `
          SELECT contracts.source_code::int AS code, contract_audits.verdict FROM contract_audits
          JOIN contracts ON contracts.id = contract_audits.contract_id
          WHERE contracts.source_code = ANY($1::bigint[]);
        `,
        values: [fixed],
      });
      expect(
        Object.fromEntries(rows.map(({ code, verdict }) => [code, verdict])),
      ).toEqual({
        [answered]: "clear",
        [sentBack]: "clear",
        [silent]: "findings",
      });

      // A run someone asks for reads every contract on its way
      source.state.peopleSearches.length = 0;
      const { id } = await orchestrator.requestAuditRun();

      expect(await orchestrator.waitForAuditRun(id)).toMatchObject({
        status: "done",
        target_count: 8,
      });
    });

    test("The bot's opinion counts what a still contract showed nights ago, and not what an active one did", async () => {
      source.setContracts([sentDaysAgo(40, 1), sentDaysAgo(1, 2)]);
      openRequests([1, 2]);
      source.setPeople([sourcePerson(1), sourcePerson(2)]);
      await nightlyRound();
      await nightsLater(5);
      await requestsAsOldAsTheContracts();

      const timesKept = () => worker.readOutput().split(KEPT).length - 1;
      const keptBefore = timesKept();
      await orchestrator.requestAuditRun();
      await retry(() => {
        if (timesKept() === keptBefore) {
          throw new Error("The opinions were not kept yet");
        }
      }, orchestrator.waitingFor(60));

      const { rows } = await database.query(`
        SELECT DISTINCT ON (contracts.source_code)
          contracts.source_code::int AS code, contract_reviews.verdict, contract_reviews.reasons
        FROM contract_reviews
        JOIN contracts ON contracts.id = contract_reviews.contract_id
        ORDER BY contracts.source_code, contract_reviews.created_at DESC;
      `);

      expect(rows).toEqual([
        {
          code: 1,
          verdict: "signature",
          reasons: [{ kind: "signature", state: "missing_buyer" }],
        },
        {
          code: 2,
          verdict: "unknown",
          reasons: [{ kind: "chat_unread" }, { kind: "signature_unchecked" }],
        },
      ]);
    });
  });
});
