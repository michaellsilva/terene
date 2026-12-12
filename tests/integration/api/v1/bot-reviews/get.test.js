import database from "#infra/database.js";
import authorization from "#models/authorization.js";
import orchestrator from "#tests/orchestrator.js";
import seed from "#tests/seed.js";

const BETA = { code: "20", name: "Cidade Beta" };
const NO_SECOND_ADDRESS = {
  kind: "finding",
  finding: { kind: "second_address", state: "blank" },
};
const NOW = new Date();
const minutesAgo = (minutes) =>
  new Date(NOW.getTime() - minutes * 60_000).toISOString();
const HAIKU = {
  model: "claude-haiku-5-5",
  asked: 4,
  kept: 0,
  failed: 0,
  input_tokens: 20_000,
  output_tokens: 400,
};

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();

  const readingId = await seed.insertDoneReading({ cities: [seed.CITY, BETA] });
  await seed.insertContracts(readingId, [
    [
      1,
      "Residencial Alfa",
      "QD 01 LT 01",
      "Corretor Um",
      "Atendente Ana",
      "pending",
    ],
    [
      2,
      "Residencial Alfa",
      "QD 01 LT 02",
      "Corretor Um",
      "Atendente Ana",
      "in_review",
    ],
    [
      3,
      "Residencial Alfa",
      "QD 01 LT 03",
      "Corretor Um",
      "Atendente Ana",
      "awaiting",
    ],
    [
      4,
      "Residencial Alfa",
      "QD 01 LT 04",
      "Corretor Um",
      "Atendente Ana",
      "pending",
    ],
  ]);
  await seed.insertContracts(
    readingId,
    [
      [
        21,
        "Jardim Beta",
        "QD 02 LT 01",
        "Corretor Dois",
        "Atendente Bia",
        "pending",
      ],
    ],
    { city: BETA },
  );
  await seed.insertReviews(1, [
    { verdict: "pendency", at: minutesAgo(30), reasons: [NO_SECOND_ADDRESS] },
  ]);
  await seed.insertReviews(21, [{ verdict: "approve", at: minutesAgo(20) }]);

  // Checked a while ago, failed, being checked, waiting, and one of a week ago that no longer shows
  await seed.insertBotReviews(1, [
    {
      at: minutesAgo(10),
      verdict: "pendency",
      reasons: [NO_SECOND_ADDRESS],
      vision: HAIKU,
    },
  ]);
  await seed.insertBotReviews(4, [
    {
      status: "failed",
      at: minutesAgo(8),
      error: {
        name: "SourceError",
        message:
          "O contrato não apareceu na busca da lista do sistema de origem.",
        action: "Clique em Ler agora para conferir a lista toda.",
      },
    },
  ]);
  await seed.insertBotReviews(2, [{ status: "running", at: minutesAgo(2) }]);
  await seed.insertBotReviews(3, [{ status: "queued", at: minutesAgo(1) }]);
  await seed.insertBotReviews(2, [
    { at: new Date(NOW.getTime() - 8 * 86_400_000).toISOString() },
  ]);
  await seed.insertBotReviews(21, [{ at: minutesAgo(5), verdict: "approve" }]);

  // The nightly round of today, with the model with vision
  await database.query({
    text: `
      INSERT INTO audit_runs (status, cities, vision, created_at, started_at, finished_at)
      VALUES ('done', $1, $2, $3, $3, $3);
    `,
    values: [
      JSON.stringify([
        { code: "10", audited_count: 5, failed_count: 0 },
        { code: "20", audited_count: 2, failed_count: 0 },
      ]),
      JSON.stringify({
        model: "claude-haiku-5-5",
        asked: 10,
        kept: 2,
        failed: 0,
        input_tokens: 50_000,
        output_tokens: 1_000,
      }),
      minutesAgo(3),
    ],
  });
});

async function get(options) {
  return fetch(`${orchestrator.origin}/api/v1/bot-reviews`, options);
}

const codesOf = (body) => body.reviews.map((item) => item.source_code);

describe("GET /api/v1/bot-reviews", () => {
  describe("Anonymous user", () => {
    test("Is refused without the feature", async () => {
      const response = await get({});
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("read:audit"),
      );
    });
  });

  describe("User who may search but is not an administrator", () => {
    test("Is refused", async () => {
      const response = await get(await orchestrator.asOperator());
      expect(response.status).toBe(403);
    });
  });

  describe("Administrator", () => {
    test("Gets the contracts being checked and waiting, then the ones checked lately", async () => {
      const response = await get(await orchestrator.asAdministrator());

      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");

      const body = await response.json();

      expect(codesOf(body)).toEqual([2, 3, 21, 4, 1]);
      expect(body.reviews.map(({ status }) => status)).toEqual([
        "running",
        "queued",
        "done",
        "failed",
        "done",
      ]);
      expect(body.reviews[4]).toEqual({
        id: expect.any(String),
        status: "done",
        source_code: 1,
        city: "Cidade Alfa",
        development: "Residencial Alfa",
        identifier: "QD 01 LT 01",
        block: "01",
        lot: "01",
        broker: "Corretor Um",
        reviewer: "Atendente Ana",
        contract_status: "pending",
        status_before: "pending",
        status_after: "pending",
        review_id: expect.any(String),
        verdict: "pendency",
        reasons: [NO_SECOND_ADDRESS],
        error: null,
        feedback: null,
        created_at: minutesAgo(10),
        started_at: minutesAgo(10),
        finished_at: minutesAgo(10),
      });
      expect(body.reviews[3].error).toMatchObject({
        message:
          "O contrato não apareceu na busca da lista do sistema de origem.",
      });
    });

    test("Never shows the client's name", async () => {
      const text = await (
        await get(await orchestrator.asAdministrator())
      ).text();

      expect(text).not.toContain("Cliente Secreto");
    });

    test("Counts the queue, what was checked today and the cost of the model with vision", async () => {
      const { summary } = await (
        await get(await orchestrator.asAdministrator())
      ).json();

      expect(summary).toEqual({
        queued: 1,
        running: 1,
        done_today: 2,
        audited_today: 7,
        vision: {
          model: "claude-haiku-5-5",
          label: "Haiku 5.5",
          files_this_month: 14,
          cost_this_month: expect.any(Number),
        },
      });
      // 70 thousand tokens in at US$ 0.10 a million, 1,400 out at US$ 0.50
      expect(summary.vision.cost_this_month).toBeCloseTo(0.0077, 6);
    });

    test("Shows what the user said of each opinion", async () => {
      const before = await (
        await get(await orchestrator.asAdministrator())
      ).json();
      const reviewId = before.reviews.find(
        ({ source_code: code }) => code === 1,
      ).review_id;

      const put = await fetch(
        `${orchestrator.origin}/api/v1/reviews/${reviewId}/feedback`,
        await orchestrator.asAdministrator({
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            agrees: false,
            note: "Tem endereço secundário",
          }),
        }),
      );
      expect(put.status).toBe(200);

      const after = await (
        await get(await orchestrator.asAdministrator())
      ).json();

      expect(
        after.reviews.find(({ source_code: code }) => code === 1).feedback,
      ).toEqual({ agrees: false, note: "Tem endereço secundário" });
    });
  });

  describe("Administrator limited to some cities", () => {
    test("Gets the contracts and the counts of its cities only", async () => {
      const { cookie } = await orchestrator.createAuthenticatedUser({
        features: authorization.features.privileged,
        cities: ["20"],
      });

      const body = await (await get({ headers: { cookie } })).json();

      expect(codesOf(body)).toEqual([21]);
      expect(body.summary).toMatchObject({
        queued: 0,
        running: 0,
        done_today: 1,
        audited_today: 2,
      });
    });
  });
});
