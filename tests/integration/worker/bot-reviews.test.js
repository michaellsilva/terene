import retry from "async-retry";
import database from "#infra/database.js";
import fakeDocuments from "#tests/fake-documents.js";
import fakeSource from "#tests/fake-source.js";
import fakeVision from "#tests/fake-vision.js";
import orchestrator from "#tests/orchestrator.js";

const { STATUS, FILE, sourceContract, sourcePerson, correctionRequest } =
  fakeSource;
const { picture } = fakeDocuments;
// What invented documents say, with the words tests/fake-source.profile.json recognizes each by
const CARD = ["IDENTITY CARD", "Republic of Nowhere", "Name: Fulano Secreto"];
const BIRTH = ["CIVIL REGISTRY", "BIRTH CERTIFICATE", "Name: Fulano Secreto"];
// A paper that is none of the documents the profile knows
const LETTER = [
  "Dear neighbour Fulano Secreto,",
  "the garden party is on Sunday.",
  "Bring the children and a cake.",
];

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
    "TRUNCATE readings, contracts, contract_status_changes, sheet_syncs, signature_sweeps, contract_signatures, contract_pendencies, contract_refreshes, contract_actions, audit_runs, contract_audits, contract_reviews, bot_reviews, review_feedback, document_kinds;",
  );
});

async function read(contracts) {
  source.setContracts(contracts);
  const { id } = await orchestrator.requestReading();
  expect((await orchestrator.waitForReading(id)).status).toBe("done");
}

async function send(codes) {
  const response = await fetch(
    `${orchestrator.origin}/api/v1/bot-reviews`,
    await orchestrator.asAdministrator({
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source_codes: codes }),
    }),
  );
  expect(response.status).toBe(201);
}

// The bot's queue once nothing waits in it
async function checked() {
  return retry(
    async () => {
      const response = await fetch(
        `${orchestrator.origin}/api/v1/bot-reviews`,
        await orchestrator.asAdministrator(),
      );
      const body = await response.json();

      if (
        body.reviews.some(({ status }) =>
          ["queued", "running"].includes(status),
        )
      ) {
        throw new Error("The bot is still checking");
      }

      return body;
    },
    { retries: 240, minTimeout: 250, factor: 1 },
  );
}

const inReview = (id, overrides) =>
  sourceContract(id, { review: { status: STATUS.inReview }, ...overrides });
const pending = (id, overrides) =>
  sourceContract(id, { review: { status: STATUS.pending }, ...overrides });

describe("The review bot's queue", () => {
  test("Reads a contract in review again, with its chat, audits its client and keeps its opinion", async () => {
    await read([inReview(1)]);
    source.setPeople([sourcePerson(1, { mother: "" })]);
    source.setChat(1, [
      correctionRequest(201, "2026-12-02T12:00:00.000", {
        field: "Address › Postal code",
        note: "ANEXAR COMPROVANTE DE ENDEREÇO",
      }),
    ]);
    source.state.chatRequests.length = 0;

    await send([1]);
    const { reviews, summary } = await checked();

    expect(reviews).toEqual([
      expect.objectContaining({
        source_code: 1,
        status: "done",
        status_before: "in_review",
        status_after: "in_review",
        verdict: "pendency",
        review_id: expect.any(String),
        error: null,
      }),
    ]);
    expect(reviews[0].reasons).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "finding" }),
        // The reviewer's request in the chat, which the bot read
        expect.objectContaining({ subject: "address_proof" }),
      ]),
    );
    expect(summary).toMatchObject({ queued: 0, running: 0, done_today: 1 });
    // A contract in review has no chat by day, but the bot reads it, as the nightly round does
    expect(source.state.chatRequests).toEqual([1]);

    const { rows } = await database.query(`
      SELECT contract_audits.verdict, contract_audits.run_id,
        (SELECT id FROM contract_reviews ORDER BY created_at DESC LIMIT 1) AS review_id
      FROM contract_audits;
    `);
    expect(rows).toEqual([
      { verdict: "findings", run_id: null, review_id: reviews[0].review_id },
    ]);
  });

  test("Gives no opinion of a contract approved meanwhile", async () => {
    await read([pending(1)]);
    source.setPeople([sourcePerson(1)]);
    source.setContracts([sourceContract(1)]);

    await send([1]);
    const { reviews } = await checked();

    expect(reviews[0]).toMatchObject({
      status: "done",
      status_before: "pending",
      status_after: "approved",
      verdict: null,
      review_id: null,
    });
  });

  test("Says why it could not check a contract gone from the list", async () => {
    await read([pending(1)]);
    source.setContracts([]);

    await send([1]);
    const { reviews } = await checked();

    expect(reviews[0]).toMatchObject({
      status: "failed",
      verdict: null,
      error: {
        name: "SourceError",
        message:
          "O contrato não apareceu na busca da lista do sistema de origem.",
      },
    });
  });

  test("Stops after five contracts in a row it could not check", async () => {
    await read([1, 2, 3, 4, 5, 6].map((id) => pending(id)));
    source.setContracts([]);

    await send([1, 2, 3, 4, 5, 6]);
    const { reviews } = await checked();
    const messages = reviews.map(({ error }) => error.message);

    expect(reviews.map(({ status }) => status)).toEqual(
      Array(6).fill("failed"),
    );
    expect(
      messages.filter(
        (message) =>
          message ===
          "O contrato não apareceu na busca da lista do sistema de origem.",
      ),
    ).toHaveLength(5);
    expect(messages).toContain(
      "O sistema de origem recusou 5 contratos seguidos, e a fila parou.",
    );
  });

  test("Checks several contracts one at a time, signing in once", async () => {
    await read([pending(1), pending(2), inReview(3)]);
    source.setPeople([1, 2, 3].map((id) => sourcePerson(id)));
    const signInsBefore = source.state.signIns;

    await send([3, 1, 2]);
    const { reviews } = await checked();

    expect(reviews.map(({ status }) => status)).toEqual([
      "done",
      "done",
      "done",
    ]);
    expect(source.state.signIns).toBe(signInsBefore + 1);
  });

  describe("When the robot cannot sign in", () => {
    afterEach(async () => {
      await orchestrator.stopWorker(worker);
      worker = await orchestrator.startWorker();
    });

    test("Stops at the first contract, without signing in again for the others", async () => {
      // The reading signs in well; then the worker gets a password the source system refuses
      await read([pending(1), pending(2), pending(3)]);
      await orchestrator.stopWorker(worker);
      worker = await orchestrator.startWorker({
        env: { SOURCE_PASSWORD: "not-the-password" },
      });
      const signInsBefore = source.state.signIns;

      await send([1, 2, 3]);
      const { reviews } = await checked();

      expect(reviews.map(({ status }) => status)).toEqual([
        "failed",
        "failed",
        "failed",
      ]);

      for (const item of reviews) {
        expect(item.error).toMatchObject({
          message: "O sistema de origem recusou o login do robô.",
        });
      }

      // One sign-in for the queue, whatever the connector tries in it
      const firstTry = source.state.signIns - signInsBefore;
      expect(firstTry).toBeGreaterThan(0);
      expect(firstTry).toBeLessThanOrEqual(2);
    });
  });

  describe("With the model with vision", () => {
    let vision;

    beforeAll(async () => {
      await orchestrator.stopWorker(worker);
      vision = await fakeVision.start();
      worker = await orchestrator.startWorker({
        env: {
          DOCUMENT_VISION: "on",
          ANTHROPIC_API_KEY: "key-of-the-test",
          ANTHROPIC_BASE_URL: vision.url,
        },
      });
    });

    afterAll(async () => {
      await orchestrator.stopWorker(worker);
      await vision.close();
      worker = await orchestrator.startWorker();
    });

    test("Keeps what the model was asked for each contract, and its cost", async () => {
      await read([pending(1)]);
      const letter = picture(LETTER);
      source.setPeople([
        sourcePerson(1, {
          files: [
            { type: FILE.identity, content: picture(CARD) },
            { type: FILE.identity, content: letter },
            { type: FILE.birthCertificate, content: picture(BIRTH) },
          ],
        }),
      ]);
      vision.answer(letter, {
        documents: ["address_proof"],
        unreadable: false,
      });

      await send([1]);
      const { reviews, summary } = await checked();

      expect(reviews[0]).toMatchObject({ status: "done", error: null });

      const { rows } = await database.query(
        "SELECT bot_reviews.vision, contract_audits.verdict FROM bot_reviews, contract_audits;",
      );
      expect(rows).toEqual([
        {
          verdict: "clear",
          vision: {
            model: "claude-opus-5-5",
            asked: 1,
            kept: 0,
            failed: 0,
            input_tokens: 1000,
            output_tokens: 50,
          },
        },
      ]);
      expect(summary.vision).toEqual({
        model: "claude-opus-5-5",
        label: "Opus 5.5",
        files_this_month: 1,
        cost_this_month: expect.any(Number),
      });
      // 1,000 tokens in at US$ 4 a million and 50 out at US$ 20
      expect(summary.vision.cost_this_month).toBeCloseTo(0.005, 6);
    });
  });
});
