import database from "#infra/database.js";
import orchestrator from "#tests/orchestrator.js";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

async function post(body) {
  return fetch(
    `${orchestrator.origin}/api/v1/audit-runs`,
    await orchestrator.asAdministrator({
      method: "POST",
      ...(body && {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    }),
  );
}

describe("POST /api/v1/audit-runs", () => {
  describe("Anonymous user", () => {
    test("Is refused without the feature", async () => {
      const response = await fetch(`${orchestrator.origin}/api/v1/audit-runs`, {
        method: "POST",
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("create:audit_run"),
      );
    });
  });

  describe("User who may search but is not an administrator", () => {
    test("Is refused", async () => {
      const response = await fetch(
        `${orchestrator.origin}/api/v1/audit-runs`,
        await orchestrator.asOperator({ method: "POST" }),
      );
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("create:audit_run"),
      );
    });
  });

  describe("Administrator", () => {
    describe("Before any finished reading", () => {
      test("Returns ValidationError", async () => {
        const response = await post();
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({
          name: "ValidationError",
          message:
            "Ainda não há leitura concluída para saber quais contratos auditar.",
          action:
            "Clique em Ler agora na conferência de contratos e peça a auditoria de novo.",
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

      test("Queues a run for the worker", async () => {
        const response = await post();
        expect(response.status).toBe(201);

        const responseBody = await response.json();
        firstId = responseBody.id;

        expect(responseBody).toEqual({
          id: responseBody.id,
          status: "queued",
          scope: null,
          reading_id: null,
          reading_finished_at: null,
          target_count: null,
          waiting_count: null,
          audited_count: 0,
          failed_count: 0,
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

      test("Returns the run already queued instead of a second one", async () => {
        const response = await post();
        expect(response.status).toBe(200);

        const responseBody = await response.json();

        expect(responseBody.id).toBe(firstId);
        expect(responseBody.status).toBe("queued");

        const count = await database.query(
          "SELECT count(*)::int AS count FROM audit_runs;",
        );
        expect(count.rows[0].count).toBe(1);
      });

      test("Queues a new run once the previous one ended", async () => {
        await database.query(
          "UPDATE audit_runs SET status = 'done', finished_at = now();",
        );

        const response = await post();
        expect(response.status).toBe(201);
        expect((await response.json()).id).not.toBe(firstId);
      });

      test("Queues a run of one group of contracts", async () => {
        await database.query(
          "UPDATE audit_runs SET status = 'done', finished_at = now();",
        );

        const response = await post({ scope: "open" });
        expect(response.status).toBe(201);
        expect(await response.json()).toMatchObject({
          status: "queued",
          scope: "open",
        });
      });

      test("Refuses a group that does not exist", async () => {
        await database.query(
          "UPDATE audit_runs SET status = 'done', finished_at = now();",
        );

        const response = await post({ scope: "everything" });
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({
          name: "ValidationError",
          message: 'Grupo desconhecido: use "approved", "open".',
          action: "Confira os dados enviados e tente de novo.",
          status_code: 400,
        });

        const count = await database.query(
          "SELECT count(*)::int AS count FROM audit_runs WHERE status = 'queued';",
        );
        expect(count.rows[0].count).toBe(0);
      });
    });
  });
});
