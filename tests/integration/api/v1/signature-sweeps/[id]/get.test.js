import database from "#infra/database.js";
import orchestrator from "#tests/orchestrator.js";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

const notFound = {
  name: "NotFoundError",
  message: "Verificação de assinaturas não encontrada.",
  action: "Verifique se o id da verificação está certo.",
  status_code: 404,
};

describe("GET /api/v1/signature-sweeps/[id]", () => {
  describe("Anonymous user", () => {
    test("Is refused without the feature", async () => {
      const response = await fetch(
        `${orchestrator.origin}/api/v1/signature-sweeps/6f1c8a52-2b0d-4c51-9a3e-0d5f1e2b7c44`,
      );
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("read:signature_sweep"),
      );
    });
  });

  describe("Default user", () => {
    test("With an existing sweep", async () => {
      const inserted = await database.query(
        "INSERT INTO signature_sweeps (status, target_count, checked_count, failed_count, started_at) VALUES ('running', 40, 12, 1, now()) RETURNING id;",
      );
      const [{ id }] = inserted.rows;

      const response = await fetch(
        `${orchestrator.origin}/api/v1/signature-sweeps/${id}`,
        await orchestrator.asOperator(),
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");

      const responseBody = await response.json();

      expect(responseBody).toMatchObject({
        id,
        status: "running",
        target_count: 40,
        checked_count: 12,
        failed_count: 1,
      });
    });

    test("With an id that does not exist", async () => {
      const response = await fetch(
        `${orchestrator.origin}/api/v1/signature-sweeps/6f1c8a52-2b0d-4c51-9a3e-0d5f1e2b7c44`,
        await orchestrator.asOperator(),
      );
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual(notFound);
    });

    test("With something that is not an id", async () => {
      const response = await fetch(
        `${orchestrator.origin}/api/v1/signature-sweeps/abc`,
        await orchestrator.asOperator(),
      );
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual(notFound);
    });
  });
});
