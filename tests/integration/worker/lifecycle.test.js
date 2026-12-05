import database from "#infra/database.js";
import orchestrator from "#tests/orchestrator.js";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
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
    });
  });
});
