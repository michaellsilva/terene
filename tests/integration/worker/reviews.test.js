import retry from "async-retry";
import database from "#infra/database.js";
import fakeSource from "#tests/fake-source.js";
import orchestrator from "#tests/orchestrator.js";

const {
  STATUS,
  FILE,
  REQUEST,
  SIGNATURE,
  sourceContract,
  sourcePerson,
  sourceProposal,
  signersOf,
  correctionRequest,
} = fakeSource;
const NO_SECOND_ADDRESS = { other: { street: "", number: null, zip: "" } };
const KEPT = "[worker] review opinions:";

let source;
let worker;

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
  source = await fakeSource.start();
  worker = await orchestrator.startWorker();
});

afterAll(async () => {
  await orchestrator.stopWorker(worker);
  await source.close();
});

beforeEach(async () => {
  source.reset();
  await database.query(
    "TRUNCATE readings, contracts, contract_integrations, contract_status_changes, sheet_syncs, signature_sweeps, contract_signatures, contract_pendencies, contract_refreshes, contract_actions, audit_runs, contract_audits, contract_reviews, bot_reviews, review_feedback, bot_attendances, bot_attendance_steps;",
  );
});

function contractIn(status, id) {
  return sourceContract(id, { review: { status } });
}

async function read(contracts) {
  source.setContracts(contracts);
  const { id } = await orchestrator.requestReading();
  const reading = await orchestrator.waitForReading(id);
  expect(reading.status).toBe("done");
  return reading;
}

// What the worker does at 3:00: a reading with its chats, the signature sweep and, last, the opinions
async function nightlyRound() {
  const keptBefore = timesKept();
  await orchestrator.sendNightlyJob();
  await waitForOpinions(keptBefore);
}

async function waitForOpinions(keptBefore) {
  await retry(() => {
    if (timesKept() === keptBefore) {
      throw new Error("The opinions were not kept yet");
    }
  }, orchestrator.waitingFor(30));
}

function timesKept() {
  return worker.readOutput().split(KEPT).length - 1;
}

async function opinions() {
  const result = await database.query(`
    SELECT
      contracts.source_code, contract_reviews.verdict, contract_reviews.reasons,
      contract_reviews.contract_status, contract_reviews.rules,
      contract_reviews.seen_at > contract_reviews.created_at AS seen_again
    FROM contract_reviews
    JOIN contracts ON contracts.id = contract_reviews.contract_id
    ORDER BY contracts.source_code, contract_reviews.created_at;
  `);

  return result.rows.map((row) => ({
    ...row,
    source_code: Number(row.source_code),
  }));
}

describe("Worker process", () => {
  describe("Keeping the review bot's opinions", () => {
    test("Keeps the opinion of each contract on its way when the nightly round ends, with the registrations as the bot read them", async () => {
      // Both reviewers ask for the second address: one client still lacks it, the other filled it in
      for (const code of [2, 4]) {
        source.setChat(code, [
          correctionRequest(code * 100, "2026-12-01T10:00:00.000", {
            field: "Address › Postal code",
            note: "FALTA O ENDEREÇO SECUNDÁRIO DO CLIENTE",
          }),
        ]);
      }

      await read([
        sourceContract(1),
        contractIn(STATUS.pending, 2),
        contractIn(STATUS.inReview, 3),
        contractIn(STATUS.pending, 4),
      ]);
      source.setPeople([
        sourcePerson(1),
        sourcePerson(2, NO_SECOND_ADDRESS),
        sourcePerson(3),
        sourcePerson(4),
      ]);
      await orchestrator.checkWithBot([2, 3, 4]);
      source.state.peopleSearches.length = 0;

      await nightlyRound();

      expect(source.state.peopleSearches).toEqual([]);

      // Nothing of the approved contract: the bot speaks of the ones still on their way
      expect(await opinions()).toEqual([
        {
          source_code: 2,
          verdict: "pendency",
          // The finding says what the request asks for, and the list of requests has nothing of it
          reasons: [
            {
              kind: "finding",
              finding: { kind: "second_address", state: "blank" },
            },
            { kind: "signature_unchecked" },
          ],
          contract_status: "pending",
          rules: "5",
          seen_again: true,
        },
        // In review, with nothing against it but the signatures
        {
          source_code: 3,
          verdict: "signature",
          reasons: [{ kind: "signature_unchecked" }],
          contract_status: "in_review",
          rules: "5",
          seen_again: true,
        },
        {
          source_code: 4,
          verdict: "recheck",
          reasons: [
            { kind: "answered", subject: "second_address" },
            { kind: "signature_unchecked" },
          ],
          contract_status: "pending",
          rules: "5",
          seen_again: true,
        },
      ]);

      const saved = await database.query(
        "SELECT contract_reviews::text AS row FROM contract_reviews;",
      );
      const text = saved.rows.map(({ row }) => row).join("\n");

      for (const secret of [
        "Cliente",
        "9000000000",
        "example.com",
        "ENDEREÇO",
        "Rua Um",
      ]) {
        expect(text).not.toContain(secret);
      }
    });

    test("Says to check again when a file was sent after the reviewer asked for a document", async () => {
      // The same request in two chats: the identity document cannot be read
      for (const code of [2, 4]) {
        source.setChat(code, [
          correctionRequest(code * 100, "2026-12-01T10:00:00.000", {
            field: "Personal data › Name",
            note: "RG ILEGÍVEL, ANEXAR DE NOVO",
          }),
        ]);
      }

      await read([
        contractIn(STATUS.pending, 2),
        contractIn(STATUS.inReview, 3),
        contractIn(STATUS.pending, 4),
      ]);
      const sent = (type, sentAt) => ({ type, sentAt });
      source.setPeople([
        // A new identity document two days later; the file host tells nothing of the third file
        sourcePerson(2, {
          files: [
            sent(FILE.identity, "2026-12-03T12:00:00Z"),
            sent(FILE.addressProof, "2026-11-20T12:00:00Z"),
            FILE.birthCertificate,
          ],
        }),
        sourcePerson(3),
        // Everything sent before the request
        sourcePerson(4, {
          files: [
            sent(FILE.identity, "2026-11-20T12:00:00Z"),
            sent(FILE.addressProof, "2026-11-20T12:00:00Z"),
            sent(FILE.birthCertificate, "2026-11-20T12:00:00Z"),
          ],
        }),
      ]);

      await orchestrator.checkWithBot([2, 3, 4]);

      expect(
        (await opinions()).map(({ source_code: code, verdict, reasons }) => [
          code,
          verdict,
          reasons,
        ]),
      ).toEqual([
        [
          2,
          "recheck",
          [
            { kind: "new_file", subject: "identity_document" },
            { kind: "signature_unchecked" },
          ],
        ],
        [3, "signature", [{ kind: "signature_unchecked" }]],
        [
          4,
          "pendency",
          [
            { kind: "request", subject: "identity_document" },
            { kind: "signature_unchecked" },
          ],
        ],
      ]);

      // Only the headers of the files, only of who has a request open, and without the session.
      // Contracts sent together have no order in the bot's queue.
      expect(source.state.fileDownloads).toEqual([]);
      expect(
        source.state.fileChecks.toSorted((a, b) =>
          a.path.localeCompare(b.path),
        ),
      ).toEqual(
        [2, 4].flatMap((code) =>
          [1, 2, 3].map((number) => ({
            path: `/files/9000000000${code}/${number}`,
            cookie: null,
          })),
        ),
      );

      // What is kept: how many files came after the request, never when
      const saved = await database.query(`
        SELECT contracts.source_code, contract_audits.facts->'sent_since' AS sent_since
        FROM contract_audits JOIN contracts ON contracts.id = contract_audits.contract_id
        ORDER BY contracts.source_code;
      `);

      expect(saved.rows.map((row) => row.sent_since)).toEqual([
        { at: expect.any(String), files: 1, undated: 1 },
        null,
        { at: expect.any(String), files: 0, undated: 0 },
      ]);
      expect(JSON.stringify(saved.rows)).not.toContain("2026-12-03");
      expect(JSON.stringify(saved.rows)).not.toContain("2026-11-20");
    });

    test("Gives the opinion of a contract in review from what the nightly round reads", async () => {
      const unreadableIdentity = (code) =>
        correctionRequest(code * 100, "2026-12-01T10:00:00.000", {
          field: "Personal data › Name",
          note: "RG ILEGÍVEL, ANEXAR DE NOVO",
        });
      const contracts = [
        // Back in review with nothing against it
        contractIn(STATUS.inReview, 3),
        // Back in review with the reviewer's request still open
        contractIn(STATUS.inReview, 5),
        // Not reviewed yet, and not sent for signing
        contractIn(STATUS.awaiting, 6),
        // In review, with a new identity document sent after the request
        contractIn(STATUS.inReview, 7),
        sourceContract(8),
      ];
      await read(contracts);
      source.setChat(5, [unreadableIdentity(5)]);
      source.setChat(7, [unreadableIdentity(7)]);
      source.setPeople([
        sourcePerson(3),
        sourcePerson(5),
        sourcePerson(6),
        sourcePerson(7, {
          files: [
            { type: FILE.identity, sentAt: "2026-12-03T12:00:00Z" },
            FILE.addressProof,
            FILE.birthCertificate,
          ],
        }),
        sourcePerson(8),
      ]);
      source.setProposals([
        sourceProposal(3, [[103, REQUEST.done]]),
        sourceProposal(5, [[105, REQUEST.open]]),
        sourceProposal(6, []),
        sourceProposal(7, [[107, REQUEST.done]]),
        sourceProposal(8, [[108, REQUEST.done]]),
      ]);
      source.setSignatures(
        105,
        signersOf({ broker: SIGNATURE.signed, buyer: SIGNATURE.waiting }),
      );

      await orchestrator.checkWithBot([3, 5, 6, 7]);
      source.state.chatRequests.length = 0;
      await nightlyRound();

      // The chat of every contract on its way, and of no approved one
      expect(source.state.chatRequests.map(Number).sort()).toEqual([
        3, 5, 6, 7,
      ]);
      expect(
        (await opinions()).map(({ source_code: code, verdict, reasons }) => [
          code,
          verdict,
          reasons,
        ]),
      ).toEqual([
        [3, "approve", []],
        [
          5,
          "pendency",
          [
            { kind: "request", subject: "identity_document" },
            { kind: "signature", state: "missing_buyer" },
          ],
        ],
        [6, "signature", [{ kind: "signature", state: "not_sent" }]],
        [7, "recheck", [{ kind: "new_file", subject: "identity_document" }]],
      ]);

      const [night] = (
        await database.query(
          "SELECT chat_total, chat_read FROM readings ORDER BY created_at DESC LIMIT 1;",
        )
      ).rows;
      expect(night).toEqual({ chat_total: 4, chat_read: 4 });

      // A reading and a sweep someone asks for during the day read what they always did: no chat and
      // no signature of a contract in review
      source.state.chatRequests.length = 0;
      const reading = await read(contracts);
      const { id } = await orchestrator.requestSignatureSweep();
      const sweep = await orchestrator.waitForSignatureSweep(id);

      expect(reading.chat_total).toBe(0);
      expect(source.state.chatRequests).toEqual([]);
      expect(sweep).toMatchObject({ status: "done", contract_count: 1 });
    });

    test("Keeps a new opinion only when it changes, and tells what the reviewers did afterwards", async () => {
      await read([
        contractIn(STATUS.pending, 2),
        contractIn(STATUS.pending, 3),
      ]);
      source.setPeople([sourcePerson(2, NO_SECOND_ADDRESS), sourcePerson(3)]);

      await orchestrator.checkWithBot([2, 3]);
      await orchestrator.checkWithBot([2, 3]);

      // The same opinions again: no new row, only the time they were last given
      expect(await opinions()).toEqual([
        expect.objectContaining({
          source_code: 2,
          verdict: "pendency",
          seen_again: true,
        }),
        expect.objectContaining({
          source_code: 3,
          verdict: "signature",
          seen_again: true,
        }),
      ]);

      // The broker fills in the second address
      source.setPeople([sourcePerson(2), sourcePerson(3)]);
      await orchestrator.checkWithBot([2, 3]);

      expect(
        (await opinions()).map(({ source_code: code, verdict }) => [
          code,
          verdict,
        ]),
      ).toEqual([
        [2, "pendency"],
        [2, "signature"],
        [3, "signature"],
      ]);

      // A reviewer approves the third contract, which the bot had nothing against
      await read([contractIn(STATUS.pending, 2), sourceContract(3)]);

      const response = await fetch(
        `${orchestrator.origin}/api/v1/reviews?verdict=all`,
        await orchestrator.asAdministrator(),
      );
      const responseBody = await response.json();

      expect(
        responseBody.contracts.map(({ source_code: code }) => code),
      ).toEqual([2]);
      expect(responseBody.shadow.verdicts).toEqual([
        { verdict: "approve", approved: 0, turned_pendency: 0, decided: 0 },
        { verdict: "signature", approved: 1, turned_pendency: 0, decided: 1 },
        { verdict: "recheck", approved: 0, turned_pendency: 0, decided: 0 },
        { verdict: "pendency", approved: 0, turned_pendency: 0, decided: 0 },
        { verdict: "unknown", approved: 0, turned_pendency: 0, decided: 0 },
      ]);
    });
  });
});
