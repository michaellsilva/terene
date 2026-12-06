import database from "#infra/database.js";
import orchestrator from "#tests/orchestrator.js";

const THIRTY_DAYS_IN_SECONDS = 30 * 24 * 60 * 60;

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

beforeEach(async () => {
  await orchestrator.deleteAllEmails();
});

async function post(body) {
  return fetch("http://localhost:3000/api/v1/sessions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const wrongCredentials = {
  name: "UnauthorizedError",
  message: "Email ou senha não conferem.",
  action: "Confira o email e a senha e tente de novo.",
  status_code: 401,
};

describe("POST /api/v1/sessions", () => {
  describe("Anonymous user", () => {
    describe("With the right email and password", () => {
      test("Opens a session and sends its cookie", async () => {
        const created = await orchestrator.activateUser(
          await orchestrator.createUser({
            email: "certo@example.com",
            password: "senha-certa-1",
          }),
        );

        const response = await post({
          email: "CERTO@example.com",
          password: "senha-certa-1",
        });
        expect(response.status).toBe(201);

        const responseBody = await response.json();

        expect(responseBody).toEqual({
          id: expect.stringMatching(/^[0-9a-f-]{36}$/),
          expires_at: expect.any(String),
          created_at: expect.any(String),
          updated_at: expect.any(String),
        });

        const lifetime =
          Date.parse(responseBody.expires_at) -
          Date.parse(responseBody.created_at);
        expect(Math.round(lifetime / 1000 / 60)).toBe(30 * 24 * 60);

        const setCookie = response.headers.get("set-cookie");
        const token = setCookie.match(/^session_id=([\w-]+);/)?.[1];

        expect(token).toHaveLength(64);
        expect(setCookie).toContain(`Max-Age=${THIRTY_DAYS_IN_SECONDS}`);
        expect(setCookie).toContain("Path=/");
        expect(setCookie).toContain("HttpOnly");
        expect(setCookie).toContain("SameSite=Lax");

        // Only the token's hash is kept
        const stored = await database.query({
          text: "SELECT token_hash FROM sessions WHERE user_id = $1;",
          values: [created.id],
        });
        expect(stored.rows).toHaveLength(1);
        expect(stored.rows[0].token_hash).toMatch(/^[0-9a-f]{64}$/);
        expect(stored.rows[0].token_hash).not.toBe(token);
      });
    });

    describe("With wrong credentials", () => {
      test("The wrong password", async () => {
        await orchestrator.activateUser(
          await orchestrator.createUser({
            email: "senha.errada@example.com",
            password: "senha-certa-1",
          }),
        );

        const response = await post({
          email: "senha.errada@example.com",
          password: "senha-errada-1",
        });
        expect(response.status).toBe(401);
        expect(await response.json()).toEqual(wrongCredentials);
      });

      test("An email without an account, with the same answer", async () => {
        const response = await post({
          email: "ninguem@example.com",
          password: "senha-certa-1",
        });
        expect(response.status).toBe(401);
        expect(await response.json()).toEqual(wrongCredentials);
      });

      test("Nothing at all", async () => {
        const response = await post({});
        expect(response.status).toBe(401);
        expect(await response.json()).toEqual(wrongCredentials);
      });
    });

    describe("With an account that cannot log in", () => {
      test("Not activated yet: refuses and emails a new link", async () => {
        await orchestrator.createUser({
          username: "sem.ativar",
          email: "sem.ativar@example.com",
          password: "senha-certa-1",
        });

        const response = await post({
          email: "sem.ativar@example.com",
          password: "senha-certa-1",
        });
        expect(response.status).toBe(403);

        expect(await response.json()).toEqual({
          name: "ForbiddenError",
          message: "Sua conta ainda não foi ativada.",
          action: "Enviamos um novo link de ativação para o seu email.",
          status_code: 403,
        });

        const email = await orchestrator.getLastEmail();
        expect(email.to).toEqual(["sem.ativar@example.com"]);
        expect(email.text).toContain("/cadastro/ativar/");
      });

      test("Not activated and the wrong password: no email goes out", async () => {
        await orchestrator.createUser({
          email: "sem.ativar.2@example.com",
          password: "senha-certa-1",
        });

        const response = await post({
          email: "sem.ativar.2@example.com",
          password: "senha-errada-1",
        });
        expect(response.status).toBe(401);
        expect(await orchestrator.getLastEmail()).toBeNull();
      });

      test("Blocked by an administrator", async () => {
        const created = await orchestrator.activateUser(
          await orchestrator.createUser({
            email: "bloqueado@example.com",
            password: "senha-certa-1",
          }),
        );
        await database.query({
          text: "UPDATE users SET features = '{}' WHERE id = $1;",
          values: [created.id],
        });

        const response = await post({
          email: "bloqueado@example.com",
          password: "senha-certa-1",
        });
        expect(response.status).toBe(403);
        expect(await response.json()).toEqual(
          orchestrator.forbidden("create:session"),
        );
      });
    });
  });
});
