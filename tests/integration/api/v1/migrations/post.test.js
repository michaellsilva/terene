import orchestrator from "#tests/orchestrator.js";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

async function post(as) {
  return fetch(
    `${orchestrator.origin}/api/v1/migrations`,
    await as({ method: "POST" }),
  );
}

describe("POST /api/v1/migrations", () => {
  describe("Anonymous user", () => {
    test("Is refused", async () => {
      const response = await post(async (options) => options);
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("create:migration"),
      );
    });
  });

  describe("Default user", () => {
    test("Is refused", async () => {
      const response = await post(orchestrator.asOperator);
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("create:migration"),
      );
    });
  });

  describe("Admin user", () => {
    describe("Running pending migrations", () => {
      test("With one pending", async () => {
        await orchestrator.asAdministrator();
        await orchestrator.rollbackLastMigration();

        const response = await post(orchestrator.asAdministrator);
        expect(response.status).toBe(201);

        const responseBody = await response.json();

        expect(responseBody).toEqual([
          {
            name: expect.stringMatching(/^\d+_/),
            timestamp: expect.any(Number),
          },
        ]);
      });

      test("With nothing pending", async () => {
        const response = await post(orchestrator.asAdministrator);
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual([]);
      });
    });

    describe("Unavailable database", () => {
      beforeAll(async () => {
        await orchestrator.asAdministrator();
        await orchestrator.stopDatabase();
      });

      afterAll(async () => {
        await orchestrator.startDatabase();
      });

      test("Returns ServiceError", async () => {
        const response = await post(orchestrator.asAdministrator);
        expect(response.status).toBe(503);

        expect(await response.json()).toEqual({
          name: "ServiceError",
          message: "Erro na conexão com o Banco de Dados.",
          action: "Verifique se o serviço está disponível.",
          status_code: 503,
        });
      });
    });
  });
});
