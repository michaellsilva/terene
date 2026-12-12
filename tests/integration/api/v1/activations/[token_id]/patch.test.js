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

// The page sends the password chosen at sign-up; createUser's is "valid-password"
async function patch(
  tokenId,
  { password = "valid-password", ...options } = {},
) {
  return fetch(`${orchestrator.origin}/api/v1/activations/${tokenId}`, {
    ...options,
    method: "PATCH",
    headers: { "content-type": "application/json", ...options.headers },
    body: JSON.stringify({ password }),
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

    describe("Without the password of the sign-up", () => {
      // Whoever signs up with someone else's email gets nothing when that person clicks the link
      test("The link alone does not activate", async () => {
        const created = await orchestrator.createUser();
        const token = await activation.create(created.id);

        const response = await patch(token.id, { password: "" });
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({
          name: "ValidationError",
          message: "Informe a senha que você escolheu no cadastro.",
          action: "Digite a senha da conta para ativá-la.",
          status_code: 400,
        });
        expect(await featuresOf(created.id)).toEqual(["read:activation_token"]);
      });

      test("A wrong password leaves the account and the link as they were", async () => {
        const created = await orchestrator.createUser();
        const token = await activation.create(created.id);

        const response = await patch(token.id, { password: "outra-senha-1" });
        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({
          name: "ForbiddenError",
          message: "A senha não confere com a do cadastro.",
          action:
            'Confira a senha. Se esqueceu, use "Esqueci a senha" no login.',
          status_code: 403,
        });
        expect(await featuresOf(created.id)).toEqual(["read:activation_token"]);

        const withTheRightOne = await patch(token.id);
        expect(withTheRightOne.status).toBe(200);
      });

      test("Wrong passwords count as failed logins of the email", async () => {
        const created = await orchestrator.createUser();
        const token = await activation.create(created.id);

        for (let attempt = 1; attempt <= 5; attempt++) {
          const guess = await patch(token.id, {
            password: `chute-${attempt}`,
            headers: { "x-forwarded-for": "203.0.113.50" },
          });
          expect(guess.status).toBe(403);
        }

        const blocked = await patch(token.id, {
          headers: { "x-forwarded-for": "203.0.113.50" },
        });
        expect(blocked.status).toBe(429);
        expect(await featuresOf(created.id)).toEqual(["read:activation_token"]);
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
