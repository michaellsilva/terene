import database from "#infra/database.js";
import orchestrator from "#tests/orchestrator.js";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

async function getPage(path) {
  const response = await fetch(`${orchestrator.origin}${path}`);
  expect(response.status).toBe(200);
  return response.text();
}

describe("GET /recuperar-senha", () => {
  describe("Anonymous user", () => {
    test("Asks for the email of the account", async () => {
      const html = await getPage("/recuperar-senha");

      expect(html).toContain(">Terene · Esqueci a senha</title>");
      expect(html).toContain('name="email"');
      expect(html).toContain("Enviar link");
      expect(html).toContain('href="/login"');
    });
  });
});

describe("GET /recuperar-senha/[token]", () => {
  describe("Anonymous user", () => {
    test("With a valid link: asks for the new password, without using the link", async () => {
      const created = await orchestrator.activateUser(
        await orchestrator.createUser({ email: "tela.troca@example.com" }),
      );
      const token = await orchestrator.requestPasswordReset(
        "tela.troca@example.com",
      );

      const html = await getPage(`/recuperar-senha/${token}`);

      expect(html).toContain(">Terene · Trocar senha</title>");
      expect(html).toContain('name="password"');
      expect(html).toContain('autoComplete="new-password"');
      expect(html).not.toContain("não vale mais");

      // Only sending the new password uses it: a mail scanner may open the page
      const stored = await database.query({
        text: "SELECT used_at FROM password_reset_tokens WHERE user_id = $1;",
        values: [created.id],
      });
      expect(stored.rows[0].used_at).toBeNull();
    });

    test("With a link that does not work: says so and offers a new one", async () => {
      const html = await getPage(`/recuperar-senha/${"b".repeat(64)}`);

      expect(html).toContain(
        "Este link de troca de senha não vale mais: ele já foi usado, expirou ou a senha já foi trocada.",
      );
      expect(html).toContain('href="/recuperar-senha"');
      expect(html).not.toContain('name="password"');
    });
  });
});
