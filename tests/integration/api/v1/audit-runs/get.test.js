import database from "#infra/database.js";
import authorization from "#models/authorization.js";
import orchestrator from "#tests/orchestrator.js";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

describe("GET /api/v1/audit-runs", () => {
  describe("Anonymous user", () => {
    test("Is refused without the feature", async () => {
      const response = await fetch(`${orchestrator.origin}/api/v1/audit-runs`);
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("read:audit"),
      );
    });
  });

  describe("User who may search but is not an administrator", () => {
    test("Is refused", async () => {
      const response = await fetch(
        `${orchestrator.origin}/api/v1/audit-runs`,
        await orchestrator.asOperator(),
      );
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("read:audit"),
      );
    });
  });

  describe("Administrator", () => {
    test("With no runs yet", async () => {
      const response = await fetch(
        `${orchestrator.origin}/api/v1/audit-runs`,
        await orchestrator.asAdministrator(),
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual([]);
    });

    test("Lists the runs from the newest", async () => {
      await database.query(`
        INSERT INTO audit_runs (status, created_at, finished_at, audited_count)
        VALUES
          ('done', now() - interval '2 hours', now() - interval '1 hour', 10),
          ('failed', now() - interval '30 minutes', now() - interval '20 minutes', 3);
      `);

      const response = await fetch(
        `${orchestrator.origin}/api/v1/audit-runs`,
        await orchestrator.asAdministrator(),
      );
      expect(response.status).toBe(200);

      const responseBody = await response.json();

      expect(
        responseBody.map(({ status, audited_count }) => [
          status,
          audited_count,
        ]),
      ).toEqual([
        ["failed", 3],
        ["done", 10],
      ]);
    });
  });

  describe("Administrator limited to some cities", () => {
    test("Gets the counters of its cities only", async () => {
      const cities = [
        {
          code: "10",
          target_count: 40,
          waiting_count: 5,
          audited_count: 30,
          failed_count: 2,
        },
        {
          code: "20",
          target_count: 9,
          waiting_count: 0,
          audited_count: 3,
          failed_count: 1,
        },
      ];
      await database.query({
        text: `
          INSERT INTO audit_runs (
            status, target_count, waiting_count, audited_count, failed_count, cities, created_at,
            started_at
          )
          VALUES ('running', 49, 5, 33, 3, $1, now(), now());
        `,
        values: [JSON.stringify(cities)],
      });
      const { cookie } = await orchestrator.createAuthenticatedUser({
        features: authorization.features.privileged,
        cities: ["20"],
      });

      const response = await fetch(`${orchestrator.origin}/api/v1/audit-runs`, {
        headers: { cookie },
      });
      expect(response.status).toBe(200);

      const [latest, ...older] = await response.json();

      expect(latest).toMatchObject({
        status: "running",
        target_count: 9,
        waiting_count: 0,
        audited_count: 3,
        failed_count: 1,
        cities: [cities[1]],
      });
      // The runs before the plan have no city to count by
      expect(
        older.map(({ audited_count, cities: counted }) => [
          audited_count,
          counted,
        ]),
      ).toEqual([
        [null, null],
        [null, null],
      ]);
    });
  });
});
