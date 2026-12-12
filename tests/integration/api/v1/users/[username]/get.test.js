import orchestrator from "#tests/orchestrator.js";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

describe("GET /api/v1/users/[username]", () => {
  describe("Anonymous user", () => {
    test("Is refused", async () => {
      const response = await fetch(
        `${orchestrator.origin}/api/v1/users/operador`,
      );
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("read:user"),
      );
    });
  });

  describe("Default user", () => {
    test("Their own account, with the email", async () => {
      const { user, cookie } = await orchestrator.createAuthenticatedUser({
        username: "Proprio",
        email: "proprio@example.com",
      });

      const response = await fetch(
        `${orchestrator.origin}/api/v1/users/proprio`,
        { headers: { cookie } },
      );
      expect(response.status).toBe(200);

      expect(await response.json()).toEqual({
        id: user.id,
        username: "Proprio",
        email: "proprio@example.com",
        features: user.features,
        cities: null,
        created_at: user.created_at.toISOString(),
        updated_at: user.updated_at.toISOString(),
      });
    });

    // Its permissions would tell who administers the accounts, and its cities what each one checks
    test("Someone else's account, only the username", async () => {
      const other = await orchestrator.createUser({
        username: "outra.pessoa",
      });

      const response = await fetch(
        `${orchestrator.origin}/api/v1/users/outra.pessoa`,
        await orchestrator.asOperator(),
      );
      expect(response.status).toBe(200);

      expect(await response.json()).toEqual({
        id: other.id,
        username: "outra.pessoa",
      });
    });

    test("A username that does not exist", async () => {
      const response = await fetch(
        `${orchestrator.origin}/api/v1/users/ninguem`,
        await orchestrator.asOperator(),
      );
      expect(response.status).toBe(404);

      expect(await response.json()).toEqual({
        name: "NotFoundError",
        message: "O nome de usuário informado não foi encontrado.",
        action: "Confira se o nome de usuário está certo.",
        status_code: 404,
      });
    });
  });

  describe("Admin user", () => {
    test("Someone else's account, with the permissions and cities but without the email", async () => {
      const other = await orchestrator.createUser({
        username: "administrada",
      });

      const response = await fetch(
        `${orchestrator.origin}/api/v1/users/administrada`,
        await orchestrator.asAdministrator(),
      );
      expect(response.status).toBe(200);

      expect(await response.json()).toEqual({
        id: other.id,
        username: "administrada",
        features: ["read:activation_token"],
        cities: [],
        created_at: other.created_at.toISOString(),
        updated_at: other.updated_at.toISOString(),
      });
    });
  });
});
