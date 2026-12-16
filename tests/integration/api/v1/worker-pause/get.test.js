import database from "#infra/database.js";
import orchestrator from "#tests/orchestrator.js";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

beforeEach(async () => {
  await database.query("TRUNCATE worker_pauses;");
});

describe("GET /api/v1/worker-pause", () => {
  describe("Anonymous user", () => {
    test("Is refused", async () => {
      const response = await fetch(
        `${orchestrator.origin}/api/v1/worker-pause`,
      );
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("read:reading"),
      );
    });
  });

  describe("User who sees the status page", () => {
    test("Sees whether the worker is stopped, and by whom", async () => {
      // The administrator's account, made by its first session
      await orchestrator.asAdministrator();
      const admin = (
        await database.query(
          "SELECT id FROM users WHERE username = 'administrador';",
        )
      ).rows[0].id;
      await database.query({
        text: "INSERT INTO worker_pauses (paused_by, paused_at) VALUES ($1, '2026-12-15T11:45:00Z');",
        values: [admin],
      });

      const response = await fetch(
        `${orchestrator.origin}/api/v1/worker-pause`,
        await orchestrator.asOperator(),
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({
        paused: true,
        paused_at: "2026-12-15T11:45:00.000Z",
        paused_by: "administrador",
        resumed_at: null,
        resumed_by: null,
      });
    });
  });
});
