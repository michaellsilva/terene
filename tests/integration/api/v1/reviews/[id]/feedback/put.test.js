import database from "#infra/database.js";
import authorization from "#models/authorization.js";
import orchestrator from "#tests/orchestrator.js";
import seed from "#tests/seed.js";

const BETA = { code: "20", name: "Cidade Beta" };
let alfaReview;
let betaReview;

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
    { verdict: "approve", at: "2026-12-04T06:00:00Z" },
  ]);
  await seed.insertReviews(21, [
    { verdict: "approve", at: "2026-12-04T06:00:00Z" },
  ]);

  const { rows } = await database.query(`
    SELECT contracts.source_code, contract_reviews.id FROM contract_reviews
    JOIN contracts ON contracts.id = contract_reviews.contract_id;
  `);
  alfaReview = rows.find((row) => Number(row.source_code) === 1).id;
  betaReview = rows.find((row) => Number(row.source_code) === 21).id;
});

beforeEach(async () => {
  await database.query("TRUNCATE review_feedback;");
});

async function put(reviewId, body, options) {
  return fetch(`${orchestrator.origin}/api/v1/reviews/${reviewId}/feedback`, {
    ...options,
    method: "PUT",
    headers: { "Content-Type": "application/json", ...options?.headers },
    body: JSON.stringify(body),
  });
}

async function kept() {
  const { rows } = await database.query(
    "SELECT review_id, agrees, note FROM review_feedback ORDER BY created_at;",
  );
  return rows;
}

describe("PUT /api/v1/reviews/[id]/feedback", () => {
  describe("Anonymous user", () => {
    test("Is refused without the feature", async () => {
      const response = await put(alfaReview, { agrees: true });
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("create:review_feedback"),
      );
    });
  });

  describe("User who may search but is not an administrator", () => {
    test("Is refused", async () => {
      const response = await put(
        alfaReview,
        { agrees: true },
        await orchestrator.asOperator(),
      );
      expect(response.status).toBe(403);
    });
  });

  describe("Administrator", () => {
    test("Keeps that it agrees with the opinion", async () => {
      const response = await put(
        alfaReview,
        { agrees: true },
        await orchestrator.asAdministrator(),
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        review_id: alfaReview,
        agrees: true,
        note: null,
        created_at: expect.any(String),
        updated_at: expect.any(String),
      });
      expect(await kept()).toEqual([
        { review_id: alfaReview, agrees: true, note: null },
      ]);
    });

    test("A new answer takes the place of the last one", async () => {
      await put(
        alfaReview,
        { agrees: true },
        await orchestrator.asAdministrator(),
      );

      const response = await put(
        alfaReview,
        { agrees: false, note: "  A certidão está anexada  " },
        await orchestrator.asAdministrator(),
      );

      expect(response.status).toBe(200);
      expect(await kept()).toEqual([
        {
          review_id: alfaReview,
          agrees: false,
          note: "A certidão está anexada",
        },
      ]);
    });

    test("Without saying whether it agrees", async () => {
      for (const body of [{}, { agrees: "sim" }]) {
        const response = await put(
          alfaReview,
          body,
          await orchestrator.asAdministrator(),
        );

        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({
          name: "ValidationError",
          message: "Diga se concorda com o parecer em agrees (true ou false).",
          action:
            'Envie, por exemplo, { "agrees": false, "note": "A certidão está anexada" }.',
          status_code: 400,
        });
      }
    });

    test("With a note that is too long", async () => {
      const response = await put(
        alfaReview,
        { agrees: false, note: "a".repeat(301) },
        await orchestrator.asAdministrator(),
      );

      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        message: "A nota do parecer passa de 300 caracteres.",
      });
      expect(await kept()).toEqual([]);
    });

    test("With an opinion that does not exist", async () => {
      for (const id of ["nada", "00000000-0000-4000-8000-000000000000"]) {
        const response = await put(
          id,
          { agrees: true },
          await orchestrator.asAdministrator(),
        );

        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({
          name: "NotFoundError",
          message: "Parecer do bot não encontrado.",
          action: "Verifique se o id do parecer está certo.",
          status_code: 404,
        });
      }
    });
  });

  describe("Administrator limited to some cities", () => {
    test("Does not find an opinion of a city it does not see", async () => {
      const { cookie } = await orchestrator.createAuthenticatedUser({
        features: authorization.features.privileged,
        cities: ["20"],
      });

      expect(
        (await put(alfaReview, { agrees: true }, { headers: { cookie } }))
          .status,
      ).toBe(404);
      expect(
        (await put(betaReview, { agrees: true }, { headers: { cookie } }))
          .status,
      ).toBe(200);
    });
  });
});
