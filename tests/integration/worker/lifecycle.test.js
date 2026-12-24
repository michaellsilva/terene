import { PgBoss } from "pg-boss";
import database from "#infra/database.js";
import orchestrator from "#tests/orchestrator.js";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

describe("Worker process", () => {
  describe("Process manager", () => {
    describe("Starting and stopping the worker", () => {
      test("Installs the job queue and exits cleanly on SIGTERM", async () => {
        const worker = await orchestrator.startWorker();

        const result = await database.query(
          "SELECT count(*)::int AS count FROM information_schema.schemata WHERE schema_name = 'pgboss';",
        );
        expect(result.rows[0].count).toBe(1);

        const exitCode = await orchestrator.stopWorker(worker);
        expect(exitCode).toBe(0);
      });

      test("Takes out the schedule of the daytime audit, which an earlier version left in the database", async () => {
        const boss = new PgBoss({
          connectionString: process.env.DATABASE_URL,
          supervise: false,
          schedule: false,
        });
        await boss.start();
        await boss.createQueue("daytime-audit");
        await boss.schedule("daytime-audit", "0 4 29 2 *");
        await boss.stop({ graceful: false });

        const schedules = async () => {
          const { rows } = await database.query(
            "SELECT name FROM pgboss.schedule ORDER BY name;",
          );
          return rows.map(({ name }) => name);
        };
        expect(await schedules()).toContain("daytime-audit");

        await orchestrator.stopWorker(await orchestrator.startWorker());

        expect(await schedules()).toEqual(["nightly-refresh"]);
      });

      test("Fails a reading that a previous worker left running", async () => {
        const inserted = await database.query(
          "INSERT INTO readings (status, started_at) VALUES ('running', now()) RETURNING id;",
        );
        const [{ id }] = inserted.rows;

        const worker = await orchestrator.startWorker();
        await orchestrator.stopWorker(worker);

        const response = await fetch(
          `${orchestrator.origin}/api/v1/readings/${id}`,
          await orchestrator.asOperator(),
        );
        expect(response.status).toBe(200);

        const responseBody = await response.json();

        expect(responseBody.status).toBe("failed");
        expect(responseBody.error).toEqual({
          name: "InterruptedError",
          message:
            "A leitura parou no meio porque o worker foi desligado ou parado.",
          action: 'Clique em "Ler agora" de novo.',
        });
        expect(Date.parse(responseBody.finished_at)).not.toBeNaN();
      });

      test("Fails a signature sweep that a previous worker left running", async () => {
        const inserted = await database.query(
          "INSERT INTO signature_sweeps (status, started_at) VALUES ('running', now()) RETURNING id;",
        );
        const [{ id }] = inserted.rows;

        const worker = await orchestrator.startWorker();
        await orchestrator.stopWorker(worker);

        const response = await fetch(
          `${orchestrator.origin}/api/v1/signature-sweeps/${id}`,
          await orchestrator.asOperator(),
        );
        expect(response.status).toBe(200);

        const responseBody = await response.json();

        expect(responseBody.status).toBe("failed");
        expect(responseBody.error).toEqual({
          name: "InterruptedError",
          message:
            "A verificação das assinaturas parou no meio porque o worker foi desligado ou parado.",
          action:
            "O que já foi verificado ficou salvo. Clique em Verificar assinaturas para continuar.",
        });
        expect(Date.parse(responseBody.finished_at)).not.toBeNaN();
      });
    });
  });
});
