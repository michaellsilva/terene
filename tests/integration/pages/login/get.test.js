import orchestrator from "#tests/orchestrator.js";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

// Addresses that the browser reads as another site: it drops tabs and line breaks, takes "\" for "/"
// and resolves the dots of "/.//", so each of these turns into "//example.org"
const OTHER_SITES = [
  "//example.org",
  "/\\example.org",
  "https://x.org",
  "/\t/example.org",
  "/\n/example.org",
  "/\r\n/example.org",
  "/\t\\example.org",
  "/.//example.org",
  "/a/..//example.org",
];

// The props the server gave the page, as the browser gets them
async function pageProps(response) {
  const html = await response.text();
  const [, data] = /<script id="__NEXT_DATA__"[^>]*>(.+?)<\/script>/s.exec(
    html,
  );
  return JSON.parse(data).props.pageProps;
}

describe("GET /login", () => {
  describe("Anonymous user", () => {
    test("Shows the login form", async () => {
      const response = await fetch(`${orchestrator.origin}/login`);
      expect(response.status).toBe(200);

      const html = await response.text();

      expect(html).toContain(">Terene · Entrar</title>");
      expect(html).toContain('name="email"');
      expect(html).toContain('name="password"');
      expect(html).toContain('href="/cadastro"');
      expect(html).toContain('href="/recuperar-senha"');
    });

    // The headers come from next.config.js, the same on every page and route
    test("Never inside another site's frame, and without the path in links out", async () => {
      for (const path of ["/login", "/api/v1/status"]) {
        const response = await fetch(`${orchestrator.origin}${path}`);
        expect(response.status).toBe(200);
        expect(response.headers.get("content-security-policy")).toBe(
          "frame-ancestors 'none'",
        );
        expect(response.headers.get("x-frame-options")).toBe("DENY");
        expect(response.headers.get("x-content-type-options")).toBe("nosniff");
        expect(response.headers.get("referrer-policy")).toBe("same-origin");
      }
    });

    test("Keeps the page that sent them here, to go on after the login", async () => {
      const response = await fetch(
        `${orchestrator.origin}/login?next=%2Fcontratos%3Fstatus%3Dpending`,
      );
      expect(response.status).toBe(200);
      expect((await pageProps(response)).next).toBe(
        "/contratos?status=pending",
      );
    });

    test("Never another site, to go on after the login", async () => {
      for (const next of OTHER_SITES) {
        const response = await fetch(
          `${orchestrator.origin}/login?${new URLSearchParams({ next })}`,
        );
        expect(response.status).toBe(200);
        expect((await pageProps(response)).next).toBe("/");
      }
    });
  });

  describe("Default user", () => {
    test("Goes on to the page that sent them here", async () => {
      const response = await fetch(
        `${orchestrator.origin}/login?next=%2Fcontratos%3Fstatus%3Dpending`,
        await orchestrator.asOperator({ redirect: "manual" }),
      );

      expect(response.status).toBe(307);
      expect(response.headers.get("location")).toBe(
        "/contratos?status=pending",
      );
    });

    test("Never to another site", async () => {
      for (const next of OTHER_SITES) {
        const response = await fetch(
          `${orchestrator.origin}/login?${new URLSearchParams({ next })}`,
          await orchestrator.asOperator({ redirect: "manual" }),
        );

        expect(response.status).toBe(307);
        expect(response.headers.get("location")).toBe("/");
      }
    });
  });
});
