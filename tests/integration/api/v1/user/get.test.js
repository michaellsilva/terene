import orchestrator from "#tests/orchestrator.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const UNAUTHORIZED = {
  name: "UnauthorizedError",
  message: "Usuário não autenticado.",
  action: "Entre com a sua conta Google da empresa.",
  status_code: 401,
};

const CLEARED_SESSION_COOKIE = {
  name: "session_id",
  value: "",
  "max-age": "0",
  path: "/",
  httponly: true,
  samesite: "Lax",
};

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

describe("GET /api/v1/user", () => {
  describe("Anonymous user", () => {
    describe("Retrieving the signed-in user", () => {
      test("Without a session", async () => {
        const response = await fetch("http://localhost:3000/api/v1/user");
        expect(response.status).toBe(401);

        const responseBody = await response.json();

        expect(responseBody).toEqual(UNAUTHORIZED);
      });

      test("With a session that does not exist", async () => {
        const response = await fetch("http://localhost:3000/api/v1/user", {
          headers: { cookie: "session_id=does-not-exist" },
        });
        expect(response.status).toBe(401);

        const responseBody = await response.json();

        expect(responseBody).toEqual(UNAUTHORIZED);
        expect(orchestrator.getCookie(response, "session_id")).toEqual(
          CLEARED_SESSION_COOKIE,
        );
      });
    });
  });

  describe("Default user", () => {
    describe("Retrieving the signed-in user", () => {
      test("With a valid session", async () => {
        const { sessionToken } = await orchestrator.signInWithGoogle({
          email: "pedro@example.com",
          name: "Pedro",
        });

        const response = await fetch("http://localhost:3000/api/v1/user", {
          headers: { cookie: `session_id=${sessionToken}` },
        });
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("no-store");

        const responseBody = await response.json();

        expect(responseBody).toEqual({
          id: expect.stringMatching(UUID),
          email: "pedro@example.com",
          name: "Pedro",
          role: "user",
          created_at: expect.any(String),
          updated_at: expect.any(String),
        });
      });

      test("With an expired session", async () => {
        const { sessionToken } = await orchestrator.signInWithGoogle({
          email: "pedro@example.com",
          name: "Pedro",
        });
        await orchestrator.expireSession(sessionToken);

        const response = await fetch("http://localhost:3000/api/v1/user", {
          headers: { cookie: `session_id=${sessionToken}` },
        });
        expect(response.status).toBe(401);

        const responseBody = await response.json();

        expect(responseBody).toEqual(UNAUTHORIZED);
        expect(orchestrator.getCookie(response, "session_id")).toEqual(
          CLEARED_SESSION_COOKIE,
        );
      });
    });
  });
});
