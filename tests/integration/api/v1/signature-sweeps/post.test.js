import database from "#infra/database.js";
import orchestrator from "#tests/orchestrator.js";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

async function post() {
  return fetch(
    `${orchestrator.origin}/api/v1/signature-sweeps`,
    await orchestrator.asOperator({
      method: "POST",
    }),
  );
}

describe("POST /api/v1/signature-sweeps", () => {
  describe("Anonymous user", () => {
    test("Is refused without the feature", async () => {
      const response = await fetch(
        `${orchestrator.origin}/api/v1/signature-sweeps`,
        { method: "POST" },
      );
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("create:signature_sweep"),
      );
    });
  });

  describe("User who may not search", () => {
    test("Is refused", async () => {
      const { cookie } = await orchestrator.createAuthenticatedUser();

      const response = await fetch(
        `${orchestrator.origin}/api/v1/signature-sweeps`,
        {
          method: "POST",
          headers: { cookie },
        },
      );
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("create:signature_sweep"),
      );
    });
  });

  describe("Default user", () => {
    describe("Before any finished reading", () => {
      test("Returns ValidationError", async () => {
        const response = await post();
        expect(response.status).toBe(400);

        const responseBody = await response.json();

        expect(responseBody).toEqual({
          name: "ValidationError",
          message:
            "Ainda não há leitura concluída para saber quais contratos verificar.",
          action:
            "Clique em Ler agora na conferência de contratos e verifique as assinaturas de novo.",
          status_code: 400,
        });
      });
    });

    describe("After a finished reading", () => {
      let firstId;

      beforeAll(async () => {
        await database.query(
          "INSERT INTO readings (status, passes, contract_count, totals, unknown_statuses, started_at, finished_at) VALUES ('done', 2, 0, '[]', '[]', now(), now());",
        );
      });

      test("Queues a sweep for the worker", async () => {
        const response = await post();
        expect(response.status).toBe(201);

        const responseBody = await response.json();
        firstId = responseBody.id;

        expect(responseBody).toEqual({
          id: responseBody.id,
          status: "queued",
          only_cities: null,
          reading_id: null,
          reading_finished_at: null,
          contract_count: null,
          listed_count: null,
          target_count: null,
          checked_count: 0,
          failed_count: 0,
          waiting_count: 0,
          unknown_signers: 0,
          cities: null,
          error: null,
          created_at: responseBody.created_at,
          started_at: null,
          finished_at: null,
        });
        expect(responseBody.id).toMatch(
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
        );
        expect(Date.parse(responseBody.created_at)).not.toBeNaN();
      });

      test("Returns the sweep already queued instead of a second one", async () => {
        const response = await post();
        expect(response.status).toBe(200);

        const responseBody = await response.json();

        expect(responseBody.id).toBe(firstId);
        expect(responseBody.status).toBe("queued");

        const count = await database.query(
          "SELECT count(*)::int AS count FROM signature_sweeps;",
        );
        expect(count.rows[0].count).toBe(1);
      });

      test("Queues a new sweep once the previous one ended", async () => {
        await database.query(
          "UPDATE signature_sweeps SET status = 'done', finished_at = now();",
        );

        const response = await post();
        expect(response.status).toBe(201);

        const responseBody = await response.json();

        expect(responseBody.id).not.toBe(firstId);
      });
    });
  });
});
