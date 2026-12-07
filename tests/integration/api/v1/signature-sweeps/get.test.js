import database from "#infra/database.js";
import orchestrator from "#tests/orchestrator.js";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

describe("GET /api/v1/signature-sweeps", () => {
  describe("Anonymous user", () => {
    test("Is refused without the feature", async () => {
      const response = await fetch(
        "http://localhost:3000/api/v1/signature-sweeps",
      );
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("read:signature_sweep"),
      );
    });
  });

  describe("Default user", () => {
    test("With no sweeps yet", async () => {
      const response = await fetch(
        "http://localhost:3000/api/v1/signature-sweeps",
        await orchestrator.asOperator(),
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");

      const responseBody = await response.json();

      expect(responseBody).toEqual([]);
    });

    test("Lists the sweeps from the newest", async () => {
      await database.query(`
        INSERT INTO signature_sweeps (status, created_at, finished_at, checked_count)
        VALUES
          ('done', now() - interval '2 hours', now() - interval '1 hour', 10),
          ('failed', now() - interval '30 minutes', now() - interval '20 minutes', 3);
      `);

      const response = await fetch(
        "http://localhost:3000/api/v1/signature-sweeps",
        await orchestrator.asOperator(),
      );
      expect(response.status).toBe(200);

      const responseBody = await response.json();

      expect(
        responseBody.map(({ status, checked_count }) => [
          status,
          checked_count,
        ]),
      ).toEqual([
        ["failed", 3],
        ["done", 10],
      ]);
    });
  });

  describe("User who sees no city", () => {
    test("Gets the sweeps of the case above without the counters, which cover every city", async () => {
      const { cookie } = await orchestrator.createAuthenticatedUser({
        cities: [],
      });

      const response = await fetch(
        "http://localhost:3000/api/v1/signature-sweeps",
        { headers: { cookie } },
      );
      expect(response.status).toBe(200);

      const responseBody = await response.json();

      expect(responseBody.length).toBeGreaterThan(0);
      expect(
        responseBody.map(({ status, checked_count, target_count }) => [
          status,
          checked_count,
          target_count,
        ]),
      ).toEqual([
        ["failed", null, null],
        ["done", null, null],
      ]);
    });
  });
});
