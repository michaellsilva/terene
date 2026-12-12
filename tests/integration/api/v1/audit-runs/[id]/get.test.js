import database from "#infra/database.js";
import orchestrator from "#tests/orchestrator.js";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

const notFound = {
  name: "NotFoundError",
  message: "Auditoria não encontrada.",
  action: "Verifique se o id da auditoria está certo.",
  status_code: 404,
};

describe("GET /api/v1/audit-runs/[id]", () => {
  describe("Anonymous user", () => {
    test("Is refused without the feature", async () => {
      const response = await fetch(
        `${orchestrator.origin}/api/v1/audit-runs/6f1c8a52-2b0d-4c51-9a3e-0d5f1e2b7c44`,
      );
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("read:audit"),
      );
    });
  });

  describe("Administrator", () => {
    test("With an existing run", async () => {
      const inserted = await database.query(
        "INSERT INTO audit_runs (status, target_count, waiting_count, audited_count, failed_count, started_at) VALUES ('running', 40, 3, 12, 1, now()) RETURNING id;",
      );
      const [{ id }] = inserted.rows;

      const response = await fetch(
        `${orchestrator.origin}/api/v1/audit-runs/${id}`,
        await orchestrator.asAdministrator(),
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toMatchObject({
        id,
        status: "running",
        target_count: 40,
        waiting_count: 3,
        audited_count: 12,
        failed_count: 1,
      });
    });

    test("With an id that does not exist", async () => {
      const response = await fetch(
        `${orchestrator.origin}/api/v1/audit-runs/6f1c8a52-2b0d-4c51-9a3e-0d5f1e2b7c44`,
        await orchestrator.asAdministrator(),
      );
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual(notFound);
    });

    test("With something that is not an id", async () => {
      const response = await fetch(
        `${orchestrator.origin}/api/v1/audit-runs/abc`,
        await orchestrator.asAdministrator(),
      );
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual(notFound);
    });
  });
});
