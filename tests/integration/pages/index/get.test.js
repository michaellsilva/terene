import orchestrator from "#tests/orchestrator.js";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

describe("GET /", () => {
  describe("Anonymous user", () => {
    describe("Opening the home page", () => {
      test("Shows the Google sign-in button", async () => {
        const response = await fetch("http://localhost:3000/");
        expect(response.status).toBe(200);

        const html = await response.text();

        expect(html).toContain(
          '<form action="/api/v1/sessions/google"><button type="submit">Entrar com Google</button></form>',
        );
      });
    });
  });

  describe("Default user", () => {
    describe("Opening the home page", () => {
      test("Shows who is signed in", async () => {
        const { sessionToken } = await orchestrator.signInWithGoogle({
          email: "pedro@example.com",
          name: "Pedro",
        });

        const response = await fetch("http://localhost:3000/", {
          headers: { cookie: `session_id=${sessionToken}` },
        });
        expect(response.status).toBe(200);

        const html = await response.text();

        expect(html).toContain("Olá, Pedro. Você entrou como usuário.");
        expect(html).not.toContain("Entrar com Google");
      });
    });
  });
});
