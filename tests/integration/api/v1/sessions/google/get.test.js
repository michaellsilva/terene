import orchestrator from "#tests/orchestrator.js";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

describe("GET /api/v1/sessions/google", () => {
  describe("Anonymous user", () => {
    describe("Starting a Google login", () => {
      test("Redirects to the identity provider", async () => {
        const response = await fetch(
          "http://localhost:3000/api/v1/sessions/google",
          { redirect: "manual" },
        );
        expect(response.status).toBe(302);

        const location = new URL(response.headers.get("location"));
        const loginState = orchestrator.getCookie(response, "login_state");

        expect(`${location.origin}${location.pathname}`).toBe(
          `${process.env.GOOGLE_OIDC_ISSUER}/authorize`,
        );
        expect(Object.fromEntries(location.searchParams)).toEqual({
          client_id: "terene-local",
          redirect_uri: "http://localhost:3000/api/v1/sessions/google/callback",
          response_type: "code",
          scope: "openid email profile",
          code_challenge: expect.stringMatching(/^[\w-]{43}$/),
          code_challenge_method: "S256",
          state: loginState.value,
          nonce: expect.stringMatching(/^[\w-]{43}$/),
          hd: "example.com",
          prompt: "select_account",
        });
        expect(loginState).toEqual({
          name: "login_state",
          value: expect.stringMatching(/^[\w-]{43}$/),
          "max-age": "600",
          path: "/api/v1/sessions/google",
          httponly: true,
          samesite: "Lax",
        });
      });
    });
  });
});
