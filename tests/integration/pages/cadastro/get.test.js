import orchestrator from "#tests/orchestrator.js";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

describe("GET /cadastro", () => {
  describe("Anonymous user", () => {
    test("Shows the sign-up form without the accepted email domain", async () => {
      const response = await fetch(`${orchestrator.origin}/cadastro`);
      expect(response.status).toBe(200);

      const html = await response.text();

      expect(html).toContain(">Terene · Criar conta</title>");
      expect(html).toContain('name="username"');
      expect(html).toContain('name="email"');
      expect(html).toContain('name="password"');
      expect(html).toContain("Use o seu email da empresa.");
      // The domain would tell anyone whose app this is
      expect(html).not.toContain("example.com");
    });
  });

  describe("Default user", () => {
    test("Goes to the home page", async () => {
      const response = await fetch(
        `${orchestrator.origin}/cadastro`,
        await orchestrator.asOperator({ redirect: "manual" }),
      );

      expect(response.status).toBe(307);
      expect(response.headers.get("location")).toBe("/");
    });
  });
});
