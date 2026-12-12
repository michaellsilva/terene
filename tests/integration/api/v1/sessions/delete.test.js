import orchestrator from "#tests/orchestrator.js";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

async function remove(cookie) {
  return fetch(`${orchestrator.origin}/api/v1/sessions`, {
    method: "DELETE",
    headers: cookie ? { cookie } : {},
  });
}

const sessionEnded = {
  name: "UnauthorizedError",
  message: "Sua sessão terminou.",
  action: "Faça login de novo.",
  status_code: 401,
};

describe("DELETE /api/v1/sessions", () => {
  describe("Anonymous user", () => {
    test("Without a session cookie", async () => {
      const response = await remove();
      expect(response.status).toBe(401);

      expect(await response.json()).toEqual({
        name: "UnauthorizedError",
        message: "Não há sessão para encerrar.",
        action: "Faça login primeiro.",
        status_code: 401,
      });
    });

    test("With the cookie of a session that does not exist", async () => {
      const response = await remove("session_id=token-que-nao-existe");
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual(sessionEnded);
    });
  });

  describe("Default user", () => {
    test("Logs out: the session ends and its cookie leaves the browser", async () => {
      const { session, cookie } = await orchestrator.createAuthenticatedUser();

      const response = await remove(cookie);
      expect(response.status).toBe(200);

      const responseBody = await response.json();

      expect(responseBody).toEqual({
        id: session.id,
        expires_at: expect.any(String),
        created_at: session.created_at.toISOString(),
        updated_at: expect.any(String),
      });
      expect(Date.parse(responseBody.expires_at)).toBeLessThanOrEqual(
        Date.now(),
      );
      expect(response.headers.get("set-cookie")).toBe(
        "session_id=invalid; Max-Age=-1; Path=/; HttpOnly; SameSite=Lax",
      );

      // The same cookie no longer works
      const userResponse = await fetch(`${orchestrator.origin}/api/v1/user`, {
        headers: { cookie },
      });
      expect(userResponse.status).toBe(401);
      expect(await userResponse.json()).toEqual(sessionEnded);
    });
  });
});
