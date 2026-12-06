import orchestrator from "#tests/orchestrator.js";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

describe("GET /login", () => {
  describe("Anonymous user", () => {
    test("Shows the login form", async () => {
      const response = await fetch("http://localhost:3000/login");
      expect(response.status).toBe(200);

      const html = await response.text();

      expect(html).toContain(">Terene · Entrar</title>");
      expect(html).toContain('name="email"');
      expect(html).toContain('name="password"');
      expect(html).toContain('href="/cadastro"');
      expect(html).toContain('href="/recuperar-senha"');
    });
  });

  describe("Default user", () => {
    test("Goes on to the page that sent them here", async () => {
      const response = await fetch(
        "http://localhost:3000/login?next=%2Fcontratos%3Fstatus%3Dpending",
        await orchestrator.asOperator({ redirect: "manual" }),
      );

      expect(response.status).toBe(307);
      expect(response.headers.get("location")).toBe(
        "/contratos?status=pending",
      );
    });

    test("Never to another site", async () => {
      for (const next of ["//example.org", "/\\example.org", "https://x.org"]) {
        const response = await fetch(
          `http://localhost:3000/login?${new URLSearchParams({ next })}`,
          await orchestrator.asOperator({ redirect: "manual" }),
        );

        expect(response.status).toBe(307);
        expect(response.headers.get("location")).toBe("/");
      }
    });
  });
});
