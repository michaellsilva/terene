import database from "#infra/database.js";
import orchestrator from "#tests/orchestrator.js";
import seed from "#tests/seed.js";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

const notFound = {
  name: "NotFoundError",
  message: "Atualização de contrato não encontrada.",
  action: "Verifique se o id da atualização está certo.",
  status_code: 404,
};

describe("GET /api/v1/contract-refreshes/[id]", () => {
  describe("Anonymous user", () => {
    test("Is refused without the feature", async () => {
      const response = await fetch(
        `${orchestrator.origin}/api/v1/contract-refreshes/6f1c8a52-2b0d-4c51-9a3e-0d5f1e2b7c44`,
      );
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("read:contract_refresh"),
      );
    });
  });

  describe("Default user", () => {
    test("With an existing refresh", async () => {
      const readingId = await seed.insertDoneReading({
        at: "2026-12-01T16:00:00Z",
      });
      await seed.insertContracts(readingId, [
        [7, "Residencial Alfa", "QD 1 LT 7", null, null, "approved"],
      ]);
      const inserted = await database.query(`
        INSERT INTO contract_refreshes (contract_id, status, status_before, status_after, started_at, finished_at)
        SELECT id, 'done', 'pending', 'approved', '2026-12-02T12:00:01Z', '2026-12-02T12:00:04Z'
        FROM contracts WHERE source_code = 7
        RETURNING id;
      `);
      const [{ id }] = inserted.rows;

      const response = await fetch(
        `${orchestrator.origin}/api/v1/contract-refreshes/${id}`,
        await orchestrator.asOperator(),
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");

      const responseBody = await response.json();

      expect(responseBody).toEqual({
        id,
        source_code: 7,
        status: "done",
        status_before: "pending",
        status_after: "approved",
        error: null,
        created_at: responseBody.created_at,
        started_at: "2026-12-02T12:00:01.000Z",
        finished_at: "2026-12-02T12:00:04.000Z",
      });
    });

    test("With the refresh of a contract of a city the user does not see", async () => {
      const inserted = await database.query(`
        INSERT INTO contract_refreshes (contract_id, status, status_before, status_after, started_at, finished_at)
        SELECT id, 'done', 'approved', 'approved', '2026-12-02T13:00:01Z', '2026-12-02T13:00:04Z'
        FROM contracts WHERE source_code = 7
        RETURNING id;
      `);
      const { cookie } = await orchestrator.createAuthenticatedUser({
        cities: ["20"],
      });

      const response = await fetch(
        `${orchestrator.origin}/api/v1/contract-refreshes/${inserted.rows[0].id}`,
        { headers: { cookie } },
      );
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual(notFound);
    });

    test("With an id that does not exist", async () => {
      const response = await fetch(
        `${orchestrator.origin}/api/v1/contract-refreshes/6f1c8a52-2b0d-4c51-9a3e-0d5f1e2b7c44`,
        await orchestrator.asOperator(),
      );
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual(notFound);
    });

    test("With something that is not an id", async () => {
      const response = await fetch(
        `${orchestrator.origin}/api/v1/contract-refreshes/abc`,
        await orchestrator.asOperator(),
      );
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual(notFound);
    });
  });
});
