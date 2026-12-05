import orchestrator from "#tests/orchestrator.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

describe("GET /api/v1/users", () => {
  describe("Anonymous user", () => {
    describe("Listing users", () => {
      test("Without a session", async () => {
        const response = await fetch("http://localhost:3000/api/v1/users");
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
    describe("Listing users", () => {
      test("Without the admin role", async () => {
        const { sessionToken } = await orchestrator.signInWithGoogle({
          email: "pedro@example.com",
          name: "Pedro",
        });

        const response = await fetch("http://localhost:3000/api/v1/users", {
          headers: { cookie: `session_id=${sessionToken}` },
        });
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
    describe("Listing users", () => {
      test("With a default user signed up", async () => {
        const { sessionToken } = await orchestrator.signInWithGoogle({
          email: "admin@example.com",
          name: "Admin",
        });

        const response = await fetch("http://localhost:3000/api/v1/users", {
          headers: { cookie: `session_id=${sessionToken}` },
        });
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("no-store");

        const responseBody = await response.json();

        expect(responseBody).toEqual([
          {
            id: expect.stringMatching(UUID),
            email: "pedro@example.com",
            name: "Pedro",
            role: "user",
            created_at: expect.any(String),
            updated_at: expect.any(String),
          },
          {
            id: expect.stringMatching(UUID),
            email: "admin@example.com",
            name: "Admin",
            role: "admin",
            created_at: expect.any(String),
            updated_at: expect.any(String),
          },
        ]);
      });
    });
  });
});
