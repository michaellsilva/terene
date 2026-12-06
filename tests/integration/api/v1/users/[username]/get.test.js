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
        "http://localhost:3000/api/v1/users/operador",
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
        "http://localhost:3000/api/v1/users/proprio",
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

    test("Someone else's account, without the email", async () => {
      const other = await orchestrator.createUser({
        username: "outra.pessoa",
      });

      const response = await fetch(
        "http://localhost:3000/api/v1/users/outra.pessoa",
        await orchestrator.asOperator(),
      );
      expect(response.status).toBe(200);

      expect(await response.json()).toEqual({
        id: other.id,
        username: "outra.pessoa",
        features: ["read:activation_token"],
        cities: [],
        created_at: other.created_at.toISOString(),
        updated_at: other.updated_at.toISOString(),
      });
    });

    test("A username that does not exist", async () => {
      const response = await fetch(
        "http://localhost:3000/api/v1/users/ninguem",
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
});
