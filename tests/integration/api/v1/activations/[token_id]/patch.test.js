import database from "#infra/database.js";
import activation from "#models/activation.js";
import authorization from "#models/authorization.js";
import orchestrator from "#tests/orchestrator.js";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

const linkNotValid = {
  name: "NotFoundError",
  message: "Este link de ativação não vale mais: ele já foi usado ou expirou.",
  action: "Faça login com seu email e senha para receber um novo link.",
  status_code: 404,
};

async function patch(tokenId, options = {}) {
  return fetch(`http://localhost:3000/api/v1/activations/${tokenId}`, {
    ...options,
    method: "PATCH",
  });
}

async function featuresOf(userId) {
  const result = await database.query({
    text: "SELECT features FROM users WHERE id = $1;",
    values: [userId],
  });
  return result.rows[0].features.toSorted();
}

describe("PATCH /api/v1/activations/[token_id]", () => {
  describe("Anonymous user", () => {
    describe("With a valid link", () => {
      test("Activates the account once", async () => {
        const created = await orchestrator.createUser();
        const token = await activation.create(created.id);

        const response = await patch(token.id);
        expect(response.status).toBe(200);

        const responseBody = await response.json();

        expect(responseBody).toEqual({
          id: token.id,
          user_id: created.id,
          used_at: expect.any(String),
          expires_at: token.expires_at.toISOString(),
          created_at: token.created_at.toISOString(),
          updated_at: expect.any(String),
        });
        // No city and no search until an administrator gives them
        expect(await featuresOf(created.id)).toEqual(
          authorization.features.activated.toSorted(),
        );
        const account = await database.query({
          text: "SELECT cities FROM users WHERE id = $1;",
          values: [created.id],
        });
        expect(account.rows[0].cities).toEqual([]);

        // The second click finds the link used
        const secondResponse = await patch(token.id);
        expect(secondResponse.status).toBe(404);
        expect(await secondResponse.json()).toEqual(linkNotValid);
      });
    });

    describe("With a link that does not work", () => {
      test("After it expired", async () => {
        const created = await orchestrator.createUser();
        const token = await activation.create(created.id);
        await database.query({
          text: "UPDATE user_activation_tokens SET expires_at = now() - interval '1 second' WHERE id = $1;",
          values: [token.id],
        });

        const response = await patch(token.id);
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual(linkNotValid);
        expect(await featuresOf(created.id)).toEqual(["read:activation_token"]);
      });

      test("That never existed", async () => {
        const response = await patch("6f1c8a52-2b0d-4c51-9a3e-0d5f1e2b7c44");
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual(linkNotValid);
      });

      test("That is not an id", async () => {
        const response = await patch("abc");
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual(linkNotValid);
      });
    });
  });

  describe("Default user", () => {
    test("Is refused: a logged-in account is already active", async () => {
      const created = await orchestrator.createUser();
      const token = await activation.create(created.id);

      const response = await patch(token.id, await orchestrator.asOperator());
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("read:activation_token"),
      );
    });
  });
});
