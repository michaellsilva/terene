import database from "#infra/database.js";
import orchestrator from "#tests/orchestrator.js";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

// Writing needs "write:review_sheet", so a write goes as the account that has it
async function post(body) {
  const as =
    body?.mode === "write"
      ? orchestrator.asSheetWriter
      : orchestrator.asOperator;

  return fetch(
    "http://localhost:3000/api/v1/sheet-syncs",
    await as({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

async function insertSync(mode, status) {
  const result = await database.query({
    text: "INSERT INTO sheet_syncs (mode, status) VALUES ($1, $2) RETURNING id;",
    values: [mode, status],
  });
  return result.rows[0].id;
}

describe("POST /api/v1/sheet-syncs", () => {
  describe("Anonymous user", () => {
    test("Is refused without the feature", async () => {
      const response = await fetch("http://localhost:3000/api/v1/sheet-syncs", {
        method: "POST",
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("create:sheet_sync"),
      );
    });
  });

  describe("Default user", () => {
    describe("Before any finished reading", () => {
      test("Returns ValidationError", async () => {
        const response = await post({ mode: "simulation" });
        expect(response.status).toBe(400);

        const responseBody = await response.json();

        expect(responseBody).toEqual({
          name: "ValidationError",
          message:
            "Ainda não há leitura concluída para comparar com a planilha.",
          action:
            "Clique em Ler agora na conferência de contratos e simule de novo.",
          status_code: 400,
        });
      });
    });

    describe("Requesting a simulation", () => {
      beforeAll(async () => {
        await database.query(
          "INSERT INTO readings (status, city_code, passes, contract_count, totals, unknown_statuses, started_at, finished_at) VALUES ('done', '10', 2, 0, '[]', '[]', now(), now());",
        );
      });

      test("Queues it for the worker", async () => {
        const response = await post({ mode: "simulation" });
        expect(response.status).toBe(201);

        const responseBody = await response.json();

        expect(responseBody).toEqual({
          id: responseBody.id,
          mode: "simulation",
          status: "queued",
          simulation_id: null,
          reading_id: null,
          reading_finished_at: null,
          sheet_row_count: null,
          eligible_count: null,
          new_rows: null,
          skipped: null,
          divergences: null,
          blank_rows: null,
          written_count: null,
          verification: null,
          error: null,
          created_at: responseBody.created_at,
          started_at: null,
          finished_at: null,
        });
        expect(responseBody.id).toMatch(
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
        );
        expect(Date.parse(responseBody.created_at)).not.toBeNaN();

        const jobs = await database.query({
          text: "SELECT data FROM pgboss.job WHERE name = 'sheet-syncs' AND data->>'syncId' = $1;",
          values: [responseBody.id],
        });

        expect(jobs.rows).toEqual([{ data: { syncId: responseBody.id } }]);
      });

      test("With an unknown mode", async () => {
        const response = await post({ mode: "append" });
        expect(response.status).toBe(400);

        const responseBody = await response.json();

        expect(responseBody).toEqual({
          name: "ValidationError",
          message: 'Informe "mode" com "simulation" ou "write".',
          action:
            'Envie {"mode": "simulation"} para simular ou {"mode": "write", "simulation_id": "<id>"} para gravar.',
          status_code: 400,
        });
      });
    });

    describe("Requesting a write", () => {
      test("Without the feature to write in the spreadsheet", async () => {
        const writeId = await insertSync("simulation", "done");
        const response = await fetch(
          "http://localhost:3000/api/v1/sheet-syncs",
          await orchestrator.asOperator({
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ mode: "write", simulation_id: writeId }),
          }),
        );
        expect(response.status).toBe(403);
        expect(await response.json()).toEqual(
          orchestrator.forbidden("write:review_sheet"),
        );
      });

      const invalidSimulation = {
        name: "ValidationError",
        message:
          'Para gravar, informe em "simulation_id" uma simulação concluída.',
        action:
          "Simule, confira as linhas e grave a partir do resultado da simulação.",
        status_code: 400,
      };

      test("Without a simulation", async () => {
        const response = await post({ mode: "write" });
        expect(response.status).toBe(400);

        const responseBody = await response.json();

        expect(responseBody).toEqual(invalidSimulation);
      });

      test("Naming a simulation that failed", async () => {
        const simulationId = await insertSync("simulation", "failed");

        const response = await post({
          mode: "write",
          simulation_id: simulationId,
        });
        expect(response.status).toBe(400);

        const responseBody = await response.json();

        expect(responseBody).toEqual(invalidSimulation);
      });

      test("Naming another write", async () => {
        const writeId = await insertSync("write", "done");

        const response = await post({ mode: "write", simulation_id: writeId });
        expect(response.status).toBe(400);

        const responseBody = await response.json();

        expect(responseBody).toEqual(invalidSimulation);
      });

      test("Naming a finished simulation", async () => {
        const simulationId = await insertSync("simulation", "done");

        const response = await post({
          mode: "write",
          simulation_id: simulationId,
        });
        expect(response.status).toBe(201);

        const responseBody = await response.json();

        expect(responseBody.mode).toBe("write");
        expect(responseBody.status).toBe("queued");
        expect(responseBody.simulation_id).toBe(simulationId);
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
        const response = await post({ mode: "simulation" });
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
