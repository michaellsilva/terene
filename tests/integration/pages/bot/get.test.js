import orchestrator from "#tests/orchestrator.js";
import seed from "#tests/seed.js";

const NO_SECOND_ADDRESS = {
  kind: "finding",
  finding: { kind: "second_address", state: "blank" },
};

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

async function getPage(path, options) {
  const response = await fetch(
    `${orchestrator.origin}${path}`,
    options ?? (await orchestrator.asAdministrator()),
  );
  expect(response.status).toBe(200);
  return response.text();
}

// The text a person reads, without tags and the markers React leaves between pieces of text
function textOf(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/g, " ")
    .replace(/<!-- -->/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");
}

describe("GET /bot", () => {
  describe("Anonymous user", () => {
    test("Goes to the login, and back here after it", async () => {
      const response = await fetch(`${orchestrator.origin}/bot`, {
        redirect: "manual",
      });

      expect(response.status).toBe(307);
      expect(response.headers.get("location")).toBe("/login?next=%2Fbot");
    });
  });

  describe("User who may search but is not an administrator", () => {
    test("Sees that the account may not open the screen", async () => {
      const html = await getPage("/bot", await orchestrator.asOperator());

      expect(html).toContain(
        "Sua conta não tem permissão para ver esta tela. Peça a um administrador.",
      );
    });
  });

  describe("Administrator", () => {
    test("With no finished reading", async () => {
      const text = textOf(await getPage("/bot"));

      expect(text).toContain("Bot de conferência");
      expect(text).toContain("Nenhuma leitura concluída ainda.");
    });

    describe("With contracts on their way", () => {
      beforeAll(async () => {
        const readingId = await seed.insertDoneReading();
        await seed.insertContracts(readingId, [
          [
            1,
            "Residencial Alfa",
            "QD 01 LT 01",
            "Corretor Um",
            "Atendente Ana",
            "pending",
            null,
            null,
            // Something to fix in the registration: the bot says there is a pendência
            {
              verdict: "findings",
              findings: [{ kind: "second_address", state: "blank" }],
            },
          ],
          [
            2,
            "Residencial Alfa",
            "QD 01 LT 02",
            "Corretor Dois",
            "Atendente Ana",
            "in_review",
          ],
          [
            3,
            "Residencial Alfa",
            "QD 01 LT 03",
            "Corretor Um",
            "Atendente Ana",
            "approved",
          ],
        ]);
        await seed.insertReviews(1, [
          {
            verdict: "pendency",
            at: new Date().toISOString(),
            reasons: [NO_SECOND_ADDRESS],
          },
        ]);
        await seed.insertBotReviews(1, [
          { verdict: "pendency", reasons: [NO_SECOND_ADDRESS] },
        ]);
        await seed.insertBotReviews(2, [{ status: "queued" }]);
      });

      test("Shows the contracts to choose, the queue and the numbers of the bot", async () => {
        const html = await getPage("/bot");
        const text = textOf(html);

        // The tabs of the bot's page, this one open
        expect(text).toContain(
          "Conferir 1 na fila Parecer 0 podem aprovar Auditoria dos aprovados 0 com achados",
        );
        expect(html).toMatch(
          /<a (?=[^>]*aria-current="page")[^>]*href="\/bot">Conferir</,
        );
        expect(text).toContain("Escolher contratos 2 contratos");
        expect(text).toContain("QD 01 LT 01");
        expect(text).toContain("QD 01 LT 02");
        expect(text).not.toContain("QD 01 LT 03");
        expect(text).toContain("Conferir agora");
        expect(text).toContain("Fila do bot");
        expect(text).toContain("0 conferindo · 1 na fila");
        expect(text).toContain("Na fila");
        expect(text).toContain("Tem pendência");
        expect(text).toContain("Concordo");
        expect(text).toContain("Discordo");
        // The numbers of the bot in one line, and a warning when the worker is not there
        expect(text).toContain(
          "1 na fila · 1 conferidos hoje · rodada da madrugada desligada",
        );
        expect(text).toContain(
          "O worker nunca foi ligado: os contratos mandados esperam até ele ligar.",
        );
        expect(text).not.toContain("Cliente Secreto");
      });

      test("Filters by status and by the last opinion", async () => {
        const byStatus = textOf(await getPage("/bot?status=in_review"));
        expect(byStatus).toContain("Escolher contratos 1 contrato");
        expect(byStatus).toContain("QD 01 LT 02");

        const byVerdict = textOf(await getPage("/bot?parecer=pendency"));
        expect(byVerdict).toContain("Escolher contratos 1 contrato");
        expect(byVerdict).toContain("QD 01 LT 01");
      });

      test("Goes back to the page without filters when a filter does not exist", async () => {
        for (const query of ["?status=approved", "?parecer=talvez"]) {
          const response = await fetch(
            `${orchestrator.origin}/bot${query}`,
            await orchestrator.asAdministrator({ redirect: "manual" }),
          );

          expect(response.status).toBe(307);
          expect(response.headers.get("location")).toBe("/bot");
        }
      });

      test("Is linked from the home page, for administrators only", async () => {
        const home = await getPage("/");

        // One link for the bot: the opinion and the audit are tabs of it
        expect(home).toContain('href="/bot"');
        expect(home).not.toContain('href="/parecer"');
        expect(home).not.toContain('href="/auditoria"');
        expect(
          await getPage("/", await orchestrator.asOperator()),
        ).not.toContain('href="/bot"');
      });
    });
  });
});
