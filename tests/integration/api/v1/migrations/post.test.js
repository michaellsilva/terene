import orchestrator from "#tests/orchestrator.js";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

describe("POST /api/v1/migrations", () => {
  describe("Anonymous user", () => {
    describe("Running pending migrations", () => {
      test("Without a session", async () => {
        const response = await fetch(
          "http://localhost:3000/api/v1/migrations",
          {
            method: "POST",
          },
        );
        expect(response.status).toBe(401);

        const responseBody = await response.json();

        expect(responseBody).toEqual({
          name: "UnauthorizedError",
          message: "Usuário não autenticado.",
          action: "Entre com a sua conta Google da empresa.",
          status_code: 401,
        });
      });
    });
  });

  describe("Default user", () => {
    describe("Running pending migrations", () => {
      test("Without the admin role", async () => {
        const { sessionToken } = await orchestrator.signInWithGoogle({
          email: "pedro@example.com",
          name: "Pedro",
        });

        const response = await fetch(
          "http://localhost:3000/api/v1/migrations",
          {
            method: "POST",
            headers: { cookie: `session_id=${sessionToken}` },
          },
        );
        expect(response.status).toBe(403);

        const responseBody = await response.json();

        expect(responseBody).toEqual({
          name: "ForbiddenError",
          message: "Você não tem permissão para executar esta ação.",
          action: "Peça a um administrador o perfil necessário para esta ação.",
          status_code: 403,
        });
      });
    });
  });

  describe("Admin user", () => {
    let sessionToken;

    beforeAll(async () => {
      ({ sessionToken } = await orchestrator.signInWithGoogle({
        email: "admin@example.com",
        name: "Admin",
      }));
    });

    describe("Running pending migrations", () => {
      test("With every migration already run", async () => {
        const response = await fetch(
          "http://localhost:3000/api/v1/migrations",
          {
            method: "POST",
            headers: { cookie: `session_id=${sessionToken}` },
          },
        );
        expect(response.status).toBe(200);

        const responseBody = await response.json();

        expect(responseBody).toEqual([]);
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
        const response = await fetch(
          "http://localhost:3000/api/v1/migrations",
          {
            method: "POST",
            headers: { cookie: `session_id=${sessionToken}` },
          },
        );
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
});
