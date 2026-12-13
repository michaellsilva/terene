import database from "#infra/database.js";
import orchestrator from "#tests/orchestrator.js";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

describe("POST /api/v1/readings", () => {
  describe("Anonymous user", () => {
    test("Is refused without the feature", async () => {
      const response = await fetch(`${orchestrator.origin}/api/v1/readings`, {
        method: "POST",
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("create:reading"),
      );
    });
  });

  describe("User who may not search", () => {
    test("Is refused", async () => {
      const { cookie } = await orchestrator.createAuthenticatedUser();

      const response = await fetch(`${orchestrator.origin}/api/v1/readings`, {
        method: "POST",
        headers: { cookie },
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("create:reading"),
      );
    });
  });

  describe("Default user", () => {
    describe("Requesting a reading", () => {
      test("Queues it for the worker", async () => {
        const response = await fetch(
          `${orchestrator.origin}/api/v1/readings`,
          await orchestrator.asOperator({
            method: "POST",
          }),
        );
        expect(response.status).toBe(201);

        const responseBody = await response.json();

        expect(responseBody).toEqual({
          id: responseBody.id,
          status: "queued",
          only_cities: null,
          cities: null,
          passes: 0,
          contract_count: null,
          totals: null,
          unknown_statuses: null,
          error: null,
          created_at: responseBody.created_at,
          started_at: null,
          finished_at: null,
          chat_total: null,
          chat_read: 0,
          chat_failed: 0,
          chat_finished_at: null,
          chat_error: null,
        });
        expect(responseBody.id).toMatch(
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
        );
        expect(Date.parse(responseBody.created_at)).not.toBeNaN();

        const jobs = await database.query({
          text: "SELECT data FROM pgboss.job WHERE name = 'readings' AND data->>'readingId' = $1;",
          values: [responseBody.id],
        });

        expect(jobs.rows).toEqual([{ data: { readingId: responseBody.id } }]);
      });
    });

    describe("Unavailable database", () => {
      beforeAll(async () => {
        await orchestrator.stopDatabase();
      });

      afterAll(async () => {
        await orchestrator.startDatabase();
      });

      test("Returns ServiceError", async () => {
        const response = await fetch(
          `${orchestrator.origin}/api/v1/readings`,
          await orchestrator.asOperator({
            method: "POST",
          }),
        );
        expect(response.status).toBe(503);

        const responseBody = await response.json();

        expect(responseBody).toEqual({
          name: "ServiceError",
          message: "Erro na conexão com o Banco de Dados.",
          action: "Verifique se o serviço está disponível.",
          status_code: 503,
        });
      });
    });
  });
});
