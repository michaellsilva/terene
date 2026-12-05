import orchestrator from "#tests/orchestrator.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const NOT_A_COMPANY_ACCOUNT = {
  name: "ForbiddenError",
  message: "Esta conta Google não é da empresa.",
  action: "Entre com a sua conta Google da empresa.",
  status_code: 403,
};

const INVALID_LOGIN_ATTEMPT = {
  name: "ValidationError",
  message: "O login com o Google expirou ou não é válido.",
  action: 'Clique em "Entrar com Google" de novo.',
  status_code: 400,
};

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

async function fetchUser(sessionToken) {
  const response = await fetch("http://localhost:3000/api/v1/user", {
    headers: { cookie: `session_id=${sessionToken}` },
  });
  expect(response.status).toBe(200);

  return response.json();
}

describe("GET /api/v1/sessions/google/callback", () => {
  describe("Anonymous user", () => {
    describe("Signing in with a company account", () => {
      let firstUser;
      let firstSessionToken;

      test("For the first time", async () => {
        const { response, sessionToken } = await orchestrator.signInWithGoogle({
          email: "maria@example.com",
          name: "Maria",
        });
        expect(response.status).toBe(302);
        expect(response.headers.get("location")).toBe("/");

        const [loginStateCookie, sessionCookie] = response.headers
          .getSetCookie()
          .map(orchestrator.parseSetCookie);

        expect(loginStateCookie).toEqual({
          name: "login_state",
          value: "",
          "max-age": "0",
          path: "/api/v1/sessions/google",
          httponly: true,
          samesite: "Lax",
        });
        expect(sessionCookie).toEqual({
          name: "session_id",
          value: expect.stringMatching(/^[\w-]{64}$/),
          "max-age": "604800",
          path: "/",
          httponly: true,
          samesite: "Lax",
        });

        firstUser = await fetchUser(sessionToken);
        firstSessionToken = sessionToken;

        expect(firstUser).toEqual({
          id: expect.stringMatching(UUID),
          email: "maria@example.com",
          name: "Maria",
          role: "user",
          created_at: expect.any(String),
          updated_at: expect.any(String),
        });
      });

      test("For the second time, after a name change at Google", async () => {
        const { response, sessionToken } = await orchestrator.signInWithGoogle({
          email: "maria@example.com",
          name: "Maria Souza",
        });
        expect(response.status).toBe(302);
        expect(sessionToken).not.toBe(firstSessionToken);

        const user = await fetchUser(sessionToken);

        expect(user).toEqual({
          ...firstUser,
          name: "Maria Souza",
          updated_at: expect.any(String),
        });
        expect(Date.parse(user.updated_at)).toBeGreaterThan(
          Date.parse(firstUser.updated_at),
        );
      });

      test("With an email in ADMIN_EMAILS", async () => {
        const { response, sessionToken } = await orchestrator.signInWithGoogle({
          email: "admin@example.com",
          name: "Admin",
        });
        expect(response.status).toBe(302);

        const user = await fetchUser(sessionToken);

        expect(user).toEqual({
          id: expect.stringMatching(UUID),
          email: "admin@example.com",
          name: "Admin",
          role: "admin",
          created_at: expect.any(String),
          updated_at: expect.any(String),
        });
      });
    });

    describe("Signing in with an account from outside the company", () => {
      test("From another domain", async () => {
        const { response, sessionToken } = await orchestrator.signInWithGoogle({
          email: "joao@outra-empresa.com",
          hostedDomain: "outra-empresa.com",
        });
        expect(response.status).toBe(403);
        expect(sessionToken).toBeUndefined();

        const responseBody = await response.json();

        expect(responseBody).toEqual(NOT_A_COMPANY_ACCOUNT);
      });

      test("With a personal account", async () => {
        const { response, sessionToken } = await orchestrator.signInWithGoogle({
          email: "joao@gmail.com",
          hostedDomain: null,
        });
        expect(response.status).toBe(403);
        expect(sessionToken).toBeUndefined();

        const responseBody = await response.json();

        expect(responseBody).toEqual(NOT_A_COMPANY_ACCOUNT);
      });

      test("With an unverified email", async () => {
        const { response, sessionToken } = await orchestrator.signInWithGoogle({
          email: "carla@example.com",
          emailVerified: false,
        });
        expect(response.status).toBe(403);
        expect(sessionToken).toBeUndefined();

        const responseBody = await response.json();

        expect(responseBody).toEqual(NOT_A_COMPANY_ACCOUNT);
      });
    });

    describe("Returning without a valid login attempt", () => {
      test("Without the login cookie", async () => {
        const { authorizeUrl } = await orchestrator.startGoogleLogin();
        const callbackUrl = await orchestrator.loginAtIdentityProvider(
          authorizeUrl,
          { email: "maria@example.com" },
        );

        const response = await orchestrator.followCallback(callbackUrl);
        expect(response.status).toBe(400);

        const responseBody = await response.json();

        expect(responseBody).toEqual(INVALID_LOGIN_ATTEMPT);
      });

      test("With the cookie of another login", async () => {
        const firstLogin = await orchestrator.startGoogleLogin();
        const secondLogin = await orchestrator.startGoogleLogin();
        const callbackUrl = await orchestrator.loginAtIdentityProvider(
          firstLogin.authorizeUrl,
          { email: "maria@example.com" },
        );

        const response = await orchestrator.followCallback(
          callbackUrl,
          secondLogin.loginState,
        );
        expect(response.status).toBe(400);

        const responseBody = await response.json();

        expect(responseBody).toEqual(INVALID_LOGIN_ATTEMPT);
      });

      test("Reusing a callback URL that already signed in", async () => {
        const { authorizeUrl, loginState } =
          await orchestrator.startGoogleLogin();
        const callbackUrl = await orchestrator.loginAtIdentityProvider(
          authorizeUrl,
          { email: "maria@example.com" },
        );

        const firstResponse = await orchestrator.followCallback(
          callbackUrl,
          loginState,
        );
        expect(firstResponse.status).toBe(302);

        const secondResponse = await orchestrator.followCallback(
          callbackUrl,
          loginState,
        );
        expect(secondResponse.status).toBe(400);

        const responseBody = await secondResponse.json();

        expect(responseBody).toEqual(INVALID_LOGIN_ATTEMPT);
      });

      test("After the login attempt expired", async () => {
        const { authorizeUrl, loginState } =
          await orchestrator.startGoogleLogin();
        const callbackUrl = await orchestrator.loginAtIdentityProvider(
          authorizeUrl,
          { email: "maria@example.com" },
        );
        await orchestrator.expireLoginAttempts();

        const response = await orchestrator.followCallback(
          callbackUrl,
          loginState,
        );
        expect(response.status).toBe(400);

        const responseBody = await response.json();

        expect(responseBody).toEqual(INVALID_LOGIN_ATTEMPT);
      });

      test("After cancelling at Google", async () => {
        const { loginState } = await orchestrator.startGoogleLogin();

        const response = await orchestrator.followCallback(
          `http://localhost:3000/api/v1/sessions/google/callback?error=access_denied&state=${loginState}`,
          loginState,
        );
        expect(response.status).toBe(400);

        const responseBody = await response.json();

        expect(responseBody).toEqual({
          name: "ValidationError",
          message: "Não foi possível concluir o login com o Google.",
          action: 'Clique em "Entrar com Google" de novo.',
          status_code: 400,
        });
      });
    });

    describe("Unavailable identity provider", () => {
      let callbackUrl;
      let loginState;

      beforeAll(async () => {
        const login = await orchestrator.startGoogleLogin();
        loginState = login.loginState;
        callbackUrl = await orchestrator.loginAtIdentityProvider(
          login.authorizeUrl,
          { email: "maria@example.com" },
        );
        await orchestrator.stopIdentityProvider();
      });

      afterAll(async () => {
        await orchestrator.startIdentityProvider();
      });

      test("Returns ServiceError", async () => {
        const response = await orchestrator.followCallback(
          callbackUrl,
          loginState,
        );
        expect(response.status).toBe(503);

        const responseBody = await response.json();

        expect(responseBody).toEqual({
          name: "ServiceError",
          message: "Serviço de login do Google indisponível no momento.",
          action: "Verifique se o serviço está disponível.",
          status_code: 503,
        });
      });
    });
  });
});
