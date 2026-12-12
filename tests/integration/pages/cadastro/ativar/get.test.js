import database from "#infra/database.js";
import activation from "#models/activation.js";
import orchestrator from "#tests/orchestrator.js";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

describe("GET /cadastro/ativar/[token]", () => {
  describe("Anonymous user", () => {
    test("Opening the link does not use it up: it asks for the password of the sign-up", async () => {
      const created = await orchestrator.createUser();
      const token = await activation.create(created.id);

      const response = await fetch(
        `${orchestrator.origin}/cadastro/ativar/${token.id}`,
      );
      expect(response.status).toBe(200);

      const html = await response.text();

      expect(html).toContain(">Terene · Ativar conta</title>");
      expect(html).toContain("Digite a senha que você escolheu no cadastro.");
      expect(html).toContain('name="password"');

      // A mail scanner that opens the link leaves the account as it was
      const stored = await database.query({
        text: "SELECT used_at FROM user_activation_tokens WHERE id = $1;",
        values: [token.id],
      });
      expect(stored.rows[0].used_at).toBeNull();
    });
  });
});
