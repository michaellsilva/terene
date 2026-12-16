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

async function press(method, options) {
  return fetch(`${orchestrator.origin}/api/v1/worker-pause`, {
    ...options,
    method,
  });
}

describe("DELETE /api/v1/worker-pause", () => {
  describe("Anonymous user", () => {
    test("Is refused", async () => {
      const response = await press("DELETE");
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("update:worker"),
      );
    });
  });

  describe("User who may search the source system", () => {
    test("Is refused: only an administrator turns the worker back on", async () => {
      await press("POST", await orchestrator.asAdministrator());

      const response = await press("DELETE", await orchestrator.asOperator());
      expect(response.status).toBe(403);

      const { rows } = await database.query(
        "SELECT count(*)::int AS count FROM worker_pauses WHERE resumed_at IS NULL;",
      );
      expect(rows[0].count).toBe(1);
    });
  });

  describe("Administrator", () => {
    test("Turns the worker back on, saying who stopped it and who turned it on", async () => {
      await press("POST", await orchestrator.asAdministrator());

      const response = await press(
        "DELETE",
        await orchestrator.asAdministrator(),
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        paused: false,
        paused_at: expect.stringMatching(ISO),
        paused_by: "administrador",
        resumed_at: expect.stringMatching(ISO),
        resumed_by: "administrador",
      });
    });

    test("Changes nothing when the worker was not stopped", async () => {
      const response = await press(
        "DELETE",
        await orchestrator.asAdministrator(),
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        paused: false,
        paused_at: null,
        paused_by: null,
        resumed_at: null,
        resumed_by: null,
      });
    });
  });
});
