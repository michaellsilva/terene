import database from "#infra/database.js";
import orchestrator from "#tests/orchestrator.js";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

async function get(cookie) {
  return fetch(`${orchestrator.origin}/api/v1/user`, {
    headers: cookie ? { cookie } : {},
  });
}

describe("GET /api/v1/user", () => {
  describe("Anonymous user", () => {
    test("Is refused", async () => {
      const response = await get();
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("read:session"),
      );
    });
  });

  describe("Default user", () => {
    describe("With a valid session", () => {
      test("Returns the user and pushes the session's end on", async () => {
        const { user, session, token, cookie } =
          await orchestrator.createAuthenticatedUser({
            username: "logado",
            email: "logado@example.com",
          });
        // The session was opened a day ago
        await database.query({
          text: "UPDATE sessions SET expires_at = expires_at - interval '1 day' WHERE id = $1;",
          values: [session.id],
        });

        const response = await get(cookie);
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe(
          "no-store, no-cache, max-age=0, must-revalidate",
        );

        const responseBody = await response.json();

        expect(responseBody).toEqual({
          id: user.id,
          username: "logado",
          email: "logado@example.com",
          features: user.features,
          cities: null,
          created_at: user.created_at.toISOString(),
          updated_at: user.updated_at.toISOString(),
        });

        const renewed = await database.query({
          text: "SELECT expires_at FROM sessions WHERE id = $1;",
          values: [session.id],
        });
        expect(renewed.rows[0].expires_at.getTime()).toBeGreaterThan(
          session.expires_at.getTime() - 60_000,
        );
        expect(response.headers.get("set-cookie")).toBe(
          `session_id=${token}; Max-Age=2592000; Path=/; HttpOnly; SameSite=Lax`,
        );
      });
    });

    describe("With a session that ended", () => {
      test("Refuses and removes the cookie", async () => {
        const { session, cookie } =
          await orchestrator.createAuthenticatedUser();
        await database.query({
          text: "UPDATE sessions SET expires_at = now() - interval '1 second' WHERE id = $1;",
          values: [session.id],
        });

        const response = await get(cookie);
        expect(response.status).toBe(401);

        expect(await response.json()).toEqual({
          name: "UnauthorizedError",
          message: "Sua sessão terminou.",
          action: "Faça login de novo.",
          status_code: 401,
        });
        expect(response.headers.get("set-cookie")).toBe(
          "session_id=invalid; Max-Age=-1; Path=/; HttpOnly; SameSite=Lax",
        );
      });
    });
  });
});
