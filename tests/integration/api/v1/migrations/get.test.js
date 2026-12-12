import orchestrator from "#tests/orchestrator.js";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

describe("GET /api/v1/migrations", () => {
  describe("Anonymous user", () => {
    test("Is refused", async () => {
      const response = await fetch(`${orchestrator.origin}/api/v1/migrations`);
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("read:migration"),
      );
    });
  });

  describe("Default user", () => {
    test("Is refused", async () => {
      const response = await fetch(
        `${orchestrator.origin}/api/v1/migrations`,
        await orchestrator.asOperator(),
      );
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("read:migration"),
      );
    });
  });

  describe("Admin user", () => {
    test("With nothing pending", async () => {
      const response = await fetch(
        `${orchestrator.origin}/api/v1/migrations`,
        await orchestrator.asAdministrator(),
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual([]);
    });

    test("Lists a pending migration without running it", async () => {
      await orchestrator.rollbackLastMigration();

      const response = await fetch(
        `${orchestrator.origin}/api/v1/migrations`,
        await orchestrator.asAdministrator(),
      );
      expect(response.status).toBe(200);

      const responseBody = await response.json();

      expect(responseBody).toEqual([
        { name: expect.stringMatching(/^\d+_/), timestamp: expect.any(Number) },
      ]);

      const secondResponse = await fetch(
        `${orchestrator.origin}/api/v1/migrations`,
        await orchestrator.asAdministrator(),
      );

      expect(await secondResponse.json()).toEqual(responseBody);
    });
  });
});
