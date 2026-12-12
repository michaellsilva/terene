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
        `${orchestrator.origin}/api/v1/signature-sweeps`,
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
        `${orchestrator.origin}/api/v1/signature-sweeps`,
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
        `${orchestrator.origin}/api/v1/signature-sweeps`,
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
        `${orchestrator.origin}/api/v1/signature-sweeps`,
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

  describe("User limited to some cities", () => {
    test("Gets the counters of its cities only, and none of the sweeps that counted every city together", async () => {
      const cities = [
        {
          code: "10",
          contract_count: 40,
          listed_count: 38,
          target_count: 12,
          checked_count: 10,
          failed_count: 2,
          unknown_signers: 1,
        },
        {
          code: "20",
          contract_count: 9,
          listed_count: 9,
          target_count: 4,
          checked_count: 3,
          failed_count: 0,
          unknown_signers: 0,
        },
      ];
      await database.query({
        text: `
          INSERT INTO signature_sweeps (
            status, contract_count, listed_count, target_count, checked_count, failed_count,
            unknown_signers, cities, created_at, started_at
          )
          VALUES ('running', 49, 47, 16, 13, 2, 1, $1, now(), now());
        `,
        values: [JSON.stringify(cities)],
      });
      const { cookie } = await orchestrator.createAuthenticatedUser({
        cities: ["20"],
      });

      const response = await fetch(
        `${orchestrator.origin}/api/v1/signature-sweeps`,
        { headers: { cookie } },
      );
      expect(response.status).toBe(200);

      const [latest, ...older] = await response.json();

      expect(latest).toMatchObject({
        status: "running",
        contract_count: 9,
        listed_count: 9,
        target_count: 4,
        checked_count: 3,
        failed_count: 0,
        unknown_signers: 0,
        cities: [cities[1]],
      });
      expect(
        older.map(({ checked_count, target_count, cities: some }) => [
          checked_count,
          target_count,
          some,
        ]),
      ).toEqual([
        [null, null, null],
        [null, null, null],
      ]);

      const everyCity = await fetch(
        `${orchestrator.origin}/api/v1/signature-sweeps`,
        await orchestrator.asOperator(),
      );
      expect(everyCity.status).toBe(200);
      expect((await everyCity.json())[0]).toMatchObject({
        contract_count: 49,
        checked_count: 13,
        cities,
      });
    });
  });
});
