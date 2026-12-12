import orchestrator from "#tests/orchestrator.js";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

describe("GET /api/v1/users", () => {
  describe("Anonymous user", () => {
    test("Is refused", async () => {
      const response = await fetch(`${orchestrator.origin}/api/v1/users`);
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("read:user:others"),
      );
    });
  });

  describe("Default user", () => {
    test("Is refused", async () => {
      const response = await fetch(
        `${orchestrator.origin}/api/v1/users`,
        await orchestrator.asOperator(),
      );
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("read:user:others"),
      );
    });
  });

  describe("Admin user", () => {
    test("Lists every account by name, with its email, features and cities", async () => {
      const pending = await orchestrator.createUser({
        username: "zeca.pendente",
      });
      const { user: limited } = await orchestrator.createAuthenticatedUser({
        username: "Bruna",
        cities: ["20"],
      });

      const response = await fetch(
        `${orchestrator.origin}/api/v1/users`,
        await orchestrator.asAdministrator(),
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");

      const responseBody = await response.json();

      expect(responseBody.map((account) => account.username)).toEqual([
        "administrador",
        "Bruna",
        "operador",
        "zeca.pendente",
      ]);
      expect(responseBody[1]).toEqual({
        id: limited.id,
        username: "Bruna",
        email: "bruna@example.com",
        features: limited.features,
        cities: ["20"],
        created_at: limited.created_at.toISOString(),
        updated_at: limited.updated_at.toISOString(),
      });
      expect(responseBody[3]).toEqual({
        id: pending.id,
        username: "zeca.pendente",
        email: "zeca.pendente@example.com",
        features: ["read:activation_token"],
        cities: [],
        created_at: pending.created_at.toISOString(),
        updated_at: pending.updated_at.toISOString(),
      });
      // Never the password hash
      for (const account of responseBody) {
        expect(Object.keys(account).toSorted()).toEqual([
          "cities",
          "created_at",
          "email",
          "features",
          "id",
          "updated_at",
          "username",
        ]);
      }
    });
  });
});
