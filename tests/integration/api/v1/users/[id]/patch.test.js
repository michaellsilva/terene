import orchestrator from "#tests/orchestrator.js";

const USER_NOT_FOUND = {
  name: "NotFoundError",
  message: "Usuário não encontrado.",
  action: "Verifique se o id do usuário está certo.",
  status_code: 404,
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

async function patchRole(id, role, sessionToken) {
  return fetch(`http://localhost:3000/api/v1/users/${id}`, {
    method: "PATCH",
    headers: {
      "content-type": "application/json",
      ...(sessionToken ? { cookie: `session_id=${sessionToken}` } : {}),
    },
    body: JSON.stringify({ role }),
  });
}

describe("PATCH /api/v1/users/[id]", () => {
  describe("Anonymous user", () => {
    describe("Changing a user's role", () => {
      test("Without a session", async () => {
        const response = await patchRole(crypto.randomUUID(), "admin");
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
    describe("Changing a user's role", () => {
      test("Without the admin role", async () => {
        const { sessionToken } = await orchestrator.signInWithGoogle({
          email: "pedro@example.com",
          name: "Pedro",
        });
        const pedro = await fetchUser(sessionToken);

        const response = await patchRole(pedro.id, "admin", sessionToken);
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
    describe("Changing a user's role", () => {
      let adminSessionToken;
      let pedroSessionToken;
      let pedro;

      beforeAll(async () => {
        ({ sessionToken: adminSessionToken } =
          await orchestrator.signInWithGoogle({
            email: "admin@example.com",
            name: "Admin",
          }));
        ({ sessionToken: pedroSessionToken } =
          await orchestrator.signInWithGoogle({
            email: "pedro@example.com",
            name: "Pedro",
          }));
        pedro = await fetchUser(pedroSessionToken);
      });

      test("Promoting a default user to admin", async () => {
        const response = await patchRole(pedro.id, "admin", adminSessionToken);
        expect(response.status).toBe(200);

        const responseBody = await response.json();

        expect(responseBody).toEqual({
          ...pedro,
          role: "admin",
          updated_at: expect.any(String),
        });
        expect(Date.parse(responseBody.updated_at)).toBeGreaterThan(
          Date.parse(pedro.updated_at),
        );

        const usersResponse = await fetch(
          "http://localhost:3000/api/v1/users",
          {
            headers: { cookie: `session_id=${pedroSessionToken}` },
          },
        );
        expect(usersResponse.status).toBe(200);
      });

      test("With an invalid role", async () => {
        const response = await patchRole(pedro.id, "owner", adminSessionToken);
        expect(response.status).toBe(400);

        const responseBody = await response.json();

        expect(responseBody).toEqual({
          name: "ValidationError",
          message: "Perfil inválido.",
          action: "Use um destes perfis: user, admin.",
          status_code: 400,
        });
      });

      test("With a user that does not exist", async () => {
        const response = await patchRole(
          crypto.randomUUID(),
          "admin",
          adminSessionToken,
        );
        expect(response.status).toBe(404);

        const responseBody = await response.json();

        expect(responseBody).toEqual(USER_NOT_FOUND);
      });

      test("With an id that is not a UUID", async () => {
        const response = await patchRole(
          "not-a-uuid",
          "admin",
          adminSessionToken,
        );
        expect(response.status).toBe(404);

        const responseBody = await response.json();

        expect(responseBody).toEqual(USER_NOT_FOUND);
      });
    });
  });
});
