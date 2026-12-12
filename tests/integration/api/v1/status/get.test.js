import orchestrator from "#tests/orchestrator.js";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

describe("GET /api/v1/status", () => {
  describe("Anonymous user", () => {
    describe("Retrieving current system status", () => {
      test("With the database available, without its version", async () => {
        const response = await fetch(`${orchestrator.origin}/api/v1/status`);
        expect(response.status).toBe(200);

        const responseBody = await response.json();

        const parsedUpdatedAt = new Date(responseBody.updated_at).toISOString();
        expect(responseBody.updated_at).toBe(parsedUpdatedAt);

        expect(responseBody.dependencies.database).toEqual({
          max_connections: 100,
          opened_connections: 1,
        });
      });
    });

    describe("Unavailable database", () => {
      beforeAll(async () => {
        await orchestrator.stopDatabase();
      });

      afterAll(async () => {
        await orchestrator.startDatabase();
      });

      test("Returns ServiceError", async () => {
        const response = await fetch(`${orchestrator.origin}/api/v1/status`);
        expect(response.status).toBe(503);

        const responseBody = await response.json();

        expect(responseBody).toEqual({
          name: "ServiceError",
          message: "Erro na conexão com o Banco de Dados.",
          action: "Verifique se o serviço está disponível.",
          status_code: 503,
        });
      });
    });
  });

  describe("Default user", () => {
    test("Sees the same as an anonymous user", async () => {
      const response = await fetch(
        `${orchestrator.origin}/api/v1/status`,
        await orchestrator.asOperator(),
      );
      expect(response.status).toBe(200);

      const responseBody = await response.json();

      expect(Object.keys(responseBody.dependencies.database).sort()).toEqual([
        "max_connections",
        "opened_connections",
      ]);
    });
  });

  describe("Admin user", () => {
    test("Sees the database version too", async () => {
      const response = await fetch(
        `${orchestrator.origin}/api/v1/status`,
        await orchestrator.asAdministrator(),
      );
      expect(response.status).toBe(200);

      const responseBody = await response.json();

      expect(responseBody.dependencies.database).toEqual({
        version: "19.0",
        max_connections: 100,
        opened_connections: expect.any(Number),
      });
    });
  });
});
