import database from "#infra/database.js";
import orchestrator from "#tests/orchestrator.js";

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

beforeEach(async () => {
  await database.query("TRUNCATE worker_pauses;");
});

async function post(options) {
  return fetch(`${orchestrator.origin}/api/v1/worker-pause`, {
    ...options,
    method: "POST",
  });
}

describe("POST /api/v1/worker-pause", () => {
  describe("Anonymous user", () => {
    test("Is refused", async () => {
      const response = await post();
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("update:worker"),
      );
    });
  });

  describe("User who may search the source system", () => {
    test("Is refused: only an administrator stops the worker", async () => {
      const response = await post(await orchestrator.asOperator());
      expect(response.status).toBe(403);

      const { rows } = await database.query(
        "SELECT count(*)::int AS count FROM worker_pauses;",
      );
      expect(rows[0].count).toBe(0);
    });
  });

  describe("Administrator", () => {
    test("Stops the worker, and a second press keeps the first one", async () => {
      const response = await post(await orchestrator.asAdministrator());
      expect(response.status).toBe(200);

      const body = await response.json();
      expect(body).toEqual({
        paused: true,
        paused_at: expect.stringMatching(ISO),
        paused_by: "administrador",
        resumed_at: null,
        resumed_by: null,
      });

      const again = await post(await orchestrator.asAdministrator());
      expect(await again.json()).toEqual(body);

      const { rows } = await database.query(
        "SELECT count(*)::int AS count FROM worker_pauses WHERE resumed_at IS NULL;",
      );
      expect(rows[0].count).toBe(1);
    });
  });
});
