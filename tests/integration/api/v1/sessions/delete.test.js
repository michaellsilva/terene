import orchestrator from "#tests/orchestrator.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

describe("DELETE /api/v1/sessions", () => {
  describe("Anonymous user", () => {
    describe("Signing out", () => {
      test("Without a session", async () => {
        const response = await fetch("http://localhost:3000/api/v1/sessions", {
          method: "DELETE",
        });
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
    describe("Signing out", () => {
      test("With a valid session", async () => {
        const { sessionToken } = await orchestrator.signInWithGoogle({
          email: "ana@example.com",
          name: "Ana",
        });

        const response = await fetch("http://localhost:3000/api/v1/sessions", {
          method: "DELETE",
          headers: { cookie: `session_id=${sessionToken}` },
        });
        expect(response.status).toBe(200);

        const responseBody = await response.json();

        expect(responseBody).toEqual({
          id: expect.stringMatching(UUID),
          expires_at: expect.any(String),
          created_at: expect.any(String),
        });
        expect(Date.parse(responseBody.expires_at)).toBeLessThanOrEqual(
          Date.now(),
        );
        expect(orchestrator.getCookie(response, "session_id")).toEqual({
          name: "session_id",
          value: "",
          "max-age": "0",
          path: "/",
          httponly: true,
          samesite: "Lax",
        });

        const userResponse = await fetch("http://localhost:3000/api/v1/user", {
          headers: { cookie: `session_id=${sessionToken}` },
        });
        expect(userResponse.status).toBe(401);
      });
    });
  });
});
