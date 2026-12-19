import database from "#infra/database.js";
import orchestrator from "#tests/orchestrator.js";
import seed from "#tests/seed.js";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

// cities: where each city of the reading stands, as the worker writes it; the readings before the cities
// have none
async function insertReading({
  status,
  passes = 2,
  totals,
  unknownStatuses,
  error,
  at,
  cities = null,
}) {
  await database.query({
    text: `
      INSERT INTO readings (
        status, cities, passes, contract_count, totals, unknown_statuses, error,
        created_at, started_at, finished_at
      )
      VALUES (
        $1, $8, $7, $2, $3, $4, $5, $6::timestamptz - interval '1 minute',
        $6::timestamptz - interval '50 seconds', CASE WHEN $9::boolean THEN $6::timestamptz END
      );
    `,
    values: [
      status,
      totals ? totals.reduce((sum, { count }) => sum + count, 0) : null,
      totals ? JSON.stringify(totals) : null,
      unknownStatuses ? JSON.stringify(unknownStatuses) : null,
      error ? JSON.stringify(error) : null,
      at,
      passes,
      cities ? JSON.stringify(cities) : null,
      status !== "running",
    ],
  });
}

function city(code, name, status, passes, contractCount = null) {
  return {
    code,
    developments: [],
    name,
    status,
    passes,
    contract_count: contractCount,
  };
}

// A choice of a drop-down list (components/picker.js)
function choice(href, label, count, { current = false } = {}) {
  const escape = (text) => text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  const selected = current
    ? '(?=[^>]*aria-current="page")'
    : "(?![^>]*aria-current)";

  return new RegExp(
    `<a(?=[^>]*href="${escape(href)}")${selected}[^>]*><span>${escape(label)}</span><span[^>]*>${count}<`,
  );
}

// A link of the bar on top of every screen, whatever the order of its attributes
function partLink(href, label, { current = false } = {}) {
  const escape = (text) => text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  const selected = current
    ? '(?=[^>]*aria-current="page")'
    : "(?![^>]*aria-current)";

  return new RegExp(
    `<a(?=[^>]*href="${escape(href)}")${selected}[^>]*>${escape(label)}</a>`,
  );
}

async function getHome(path = "/") {
  const response = await fetch(
    `${orchestrator.origin}${path}`,
    await orchestrator.asOperator(),
  );
  expect(response.status).toBe(200);
  return response.text();
}

describe("GET /", () => {
  describe("Anonymous user", () => {
    test("Goes to the login, and back here after it", async () => {
      const response = await fetch(`${orchestrator.origin}/`, {
        redirect: "manual",
      });

      expect(response.status).toBe(307);
      expect(response.headers.get("location")).toBe("/login?next=%2F");
    });
  });

  describe("The bar on top of the screens", () => {
    test("Has the parts the account may open, and who is logged in", async () => {
      const operator = await getHome();

      expect(operator).toMatch(partLink("/", "Início", { current: true }));
      expect(operator).toMatch(partLink("/contratos", "Contratos"));
      expect(operator).toMatch(partLink("/relatorios", "Relatórios"));
      expect(operator).toMatch(partLink("/status", "Status"));
      expect(operator).not.toContain('href="/bot"');
      expect(operator).not.toContain('href="/usuarios"');
      expect(operator).toContain("Conectado como ");
      expect(operator).toContain(">Sair</button>");

      const administrator = await (
        await fetch(
          `${orchestrator.origin}/bot/parecer`,
          await orchestrator.asAdministrator(),
        )
      ).text();

      // A tab of the bot is inside its part
      expect(administrator).toMatch(
        partLink("/bot", "Bot de conferência", { current: true }),
      );
      expect(administrator).toMatch(partLink("/usuarios", "Usuários"));
      expect(administrator).toMatch(partLink("/", "Início"));
    });
  });

  describe("Default user", () => {
    describe("Opening the summary", () => {
      test("With no readings yet", async () => {
        const response = await fetch(
          `${orchestrator.origin}/`,
          await orchestrator.asOperator(),
        );
        expect(response.status).toBe(200);

        const html = await response.text();

        expect(html).toContain("Conferência de contratos");
        expect(html).toContain("Nenhuma leitura concluída ainda.");
        expect(html).toContain(
          "Nenhuma leitura ainda. Clique em Ler agora para fazer a primeira.",
        );
      });

      test("With a finished reading", async () => {
        await insertReading({
          status: "done",
          at: "2026-12-01T13:00:00Z",
          unknownStatuses: [],
          totals: [
            { development: "Jardim Beta", status: "pending", count: 1 },
            { development: "Residencial Alfa", status: "approved", count: 3 },
            { development: "Residencial Alfa", status: "awaiting", count: 1 },
            { development: "Residencial Alfa", status: "cancelled", count: 1 },
          ],
        });

        const response = await fetch(
          `${orchestrator.origin}/`,
          await orchestrator.asOperator(),
        );
        expect(response.status).toBe(200);

        const html = await response.text();

        // 13:00 UTC is 10:00 in Brasília, and the cancelled contract stays out of the total
        expect(html).toContain(
          "Posição de 01/12 às 10h00 · 5 contratos em 2 empreendimentos",
        );
        expect(html).toContain(">Residencial Alfa</h2>");
        expect(html).toContain(">Jardim Beta</h2>");
        expect(html).toContain(">75,0%</td>");
        expect(html).toContain("1 contrato cancelado fica fora do total.");
        expect(html.indexOf(">Residencial Alfa</h2>")).toBeLessThan(
          html.indexOf(">Jardim Beta</h2>"),
        );
        // One link for the reports, which are tabs of one page
        expect(html).toMatch(partLink("/relatorios", "Relatórios"));
        expect(html).not.toContain('href="/pendencias"');
        expect(html).not.toContain('href="/assinaturas"');
      });

      test("With a reading that failed after the finished one", async () => {
        await insertReading({
          status: "failed",
          at: "2026-12-01T14:00:00Z",
          error: {
            name: "SourceError",
            message: "O sistema de origem recusou o login do robô.",
            action:
              "Confira SOURCE_LOGIN e SOURCE_PASSWORD no .env.local: a senha pode ter mudado.",
          },
        });

        const response = await fetch(
          `${orchestrator.origin}/`,
          await orchestrator.asOperator(),
        );
        expect(response.status).toBe(200);

        const html = await response.text();

        expect(html).toContain(
          "A leitura de 01/12 às 10h59 falhou. O sistema de origem recusou o login do robô. Confira SOURCE_LOGIN e SOURCE_PASSWORD no .env.local: a senha pode ter mudado. Os números abaixo são da última leitura completa.",
        );
        expect(html).toContain("Posição de 01/12 às 10h00");
      });

      test("With status codes the profile does not know", async () => {
        await insertReading({
          status: "done",
          at: "2026-12-01T15:00:00Z",
          unknownStatuses: [999],
          totals: [
            { development: "Residencial Alfa", status: "approved", count: 1 },
            { development: "Residencial Alfa", status: "unknown", count: 1 },
          ],
        });

        const response = await fetch(
          `${orchestrator.origin}/`,
          await orchestrator.asOperator(),
        );
        expect(response.status).toBe(200);

        const html = await response.text();

        expect(html).toContain("Posição de 01/12 às 12h00");
        expect(html).toContain(
          "A última leitura trouxe status que o perfil não conhece (códigos 999).",
        );
        expect(html).toContain("Status desconhecido");
        expect(html).not.toContain("falhou.");
      });

      test("With a reading that did not close", async () => {
        await insertReading({
          status: "mismatched",
          passes: 4,
          at: "2026-12-01T16:00:00Z",
        });

        const response = await fetch(
          `${orchestrator.origin}/`,
          await orchestrator.asOperator(),
        );
        expect(response.status).toBe(200);

        const html = await response.text();

        expect(html).toContain(
          "A leitura de 01/12 às 12h59 não fechou: entraram ou saíram contratos da lista durante as 4 passadas. Tente de novo em alguns minutos. Os números abaixo são da última leitura completa.",
        );
        expect(html).toContain("Posição de 01/12 às 12h00");
      });

      test("With a reading that did not close in one of its cities", async () => {
        await insertReading({
          status: "mismatched",
          passes: 6,
          at: "2026-12-01T16:30:00Z",
          cities: [
            city("10", "Cidade Alfa", "done", 2, 5),
            city("20", "Cidade Beta", "mismatched", 4),
          ],
        });

        const html = await getHome();

        expect(html).toContain(
          "A leitura de 01/12 às 13h29 não fechou: entraram ou saíram contratos da lista de Cidade Beta durante as 4 passadas. Tente de novo em alguns minutos.",
        );
      });

      test("With the contracts of more than one city", async () => {
        await insertReading({
          status: "done",
          at: "2026-12-01T17:00:00Z",
          unknownStatuses: [],
          cities: [
            city("10", "Cidade Alfa", "done", 2, 4),
            city("20", "Cidade Beta", "done", 2, 3),
          ],
          totals: [
            {
              city: "Cidade Alfa",
              development: "Residencial Alfa",
              status: "approved",
              count: 4,
            },
            {
              city: "Cidade Beta",
              development: "Jardim Delta",
              status: "approved",
              count: 2,
            },
            {
              city: "Cidade Beta",
              development: "Jardim Delta",
              status: "pending",
              count: 1,
            },
          ],
        });

        const html = await getHome();

        expect(html).toContain(
          "Posição de 01/12 às 14h00 · 7 contratos em 2 empreendimentos",
        );
        // The list of cities, with each one's total, and each card under its city's name
        expect(html).toContain('aria-label="Cidade: Todas as cidades"');
        expect(html).toMatch(
          choice("/", "Todas as cidades", 7, { current: true }),
        );
        expect(html).toMatch(choice("/?cidade=Cidade+Beta", "Cidade Beta", 3));
        expect(html).toMatch(
          />Cidade Alfa<\/p><header[^>]*><h2[^>]*>Residencial Alfa<\/h2>/,
        );
        expect(html).toMatch(
          />Cidade Beta<\/p><header[^>]*><h2[^>]*>Jardim Delta<\/h2>/,
        );
        expect(html).toContain(
          'href="/contratos?cidade=Cidade+Beta&amp;empreendimento=Jardim+Delta&amp;status=pending"',
        );

        const filtered = await getHome("/?cidade=Cidade+Beta");

        expect(filtered).toContain(
          "Posição de 01/12 às 14h00 · 3 contratos em 1 empreendimento de Cidade Beta",
        );
        expect(filtered).toMatch(
          choice("/?cidade=Cidade+Beta", "Cidade Beta", 3, { current: true }),
        );
        expect(filtered).toContain('aria-label="Cidade: Cidade Beta"');
        expect(filtered).toMatch(choice("/", "Todas as cidades", 7));
        expect(filtered).toContain(">Jardim Delta</h2>");
        expect(filtered).not.toContain(">Residencial Alfa</h2>");
        // The other parts of the app open on the city chosen here
        expect(filtered).toMatch(
          partLink("/contratos?cidade=Cidade+Beta", "Contratos"),
        );
        expect(filtered).toMatch(
          partLink("/relatorios?cidade=Cidade+Beta", "Relatórios"),
        );

        // A city the reading does not have shows all of them
        const unknown = await getHome("/?cidade=Cidade+Gama");

        expect(unknown).toContain(">Residencial Alfa</h2>");
        expect(unknown).toContain(">Jardim Delta</h2>");
      });

      test("With a reading going through its cities", async () => {
        await insertReading({
          status: "running",
          passes: 3,
          at: "2026-12-01T18:00:00Z",
          cities: [
            city("10", "Cidade Alfa", "done", 2, 4),
            city("20", null, "reading", 1),
            city("30", null, "queued", 0),
          ],
        });

        const html = await getHome();

        // The name of a city comes with its first pass
        expect(html).toContain(
          "Lendo a lista de contratos (cidade 2 de 3): passada 2.",
        );

        await database.query(
          "UPDATE readings SET status = 'failed', finished_at = now() WHERE status = 'running';",
        );
      });
    });

    describe("Opening the contracts of a status", () => {
      test("Links each status to its contracts and counts the approved ones lacking a signature", async () => {
        const readingId = await seed.insertDoneReading({
          totals: [
            {
              city: "Cidade Alfa",
              development: "Vila Gama",
              status: "approved",
              count: 3,
            },
            {
              city: "Cidade Alfa",
              development: "Vila Gama",
              status: "pending",
              count: 1,
            },
          ],
        });
        await seed.insertContracts(readingId, [
          [
            21,
            "Vila Gama",
            "QD 1 LT 1",
            "Ana Corretora",
            "Bia Atendente",
            "approved",
            "missing_broker",
          ],
          [
            22,
            "Vila Gama",
            "QD 1 LT 2",
            "Ana Corretora",
            "Bia Atendente",
            "approved",
            "missing_buyer",
          ],
          [
            23,
            "Vila Gama",
            "QD 1 LT 3",
            "Ana Corretora",
            "Bia Atendente",
            "approved",
            "signed",
          ],
          [
            24,
            "Vila Gama",
            "QD 1 LT 4",
            "Ana Corretora",
            "Bia Atendente",
            "pending",
            null,
          ],
        ]);

        const response = await fetch(
          `${orchestrator.origin}/`,
          await orchestrator.asOperator(),
        );
        expect(response.status).toBe(200);

        const html = await response.text();

        expect(html).toContain(
          'href="/contratos?cidade=Cidade+Alfa&amp;empreendimento=Vila+Gama&amp;status=approved"',
        );
        expect(html).toContain(
          'href="/contratos?cidade=Cidade+Alfa&amp;empreendimento=Vila+Gama&amp;status=pending"',
        );
        expect(html).toContain(
          'href="/contratos?cidade=Cidade+Alfa&amp;empreendimento=Vila+Gama&amp;status=approved&amp;assinatura=pending"',
        );
        expect(html).toContain(
          "2 aprovados sem a assinatura do corretor ou do comprador",
        );
        // One city: no filter, and no city above the card
        expect(html).not.toContain('aria-label="Cidade"');
        expect(html).not.toContain(">Cidade Alfa</p>");
        expect(html).toContain("Ler agora");
      });
    });
  });

  describe("User limited to some cities", () => {
    beforeAll(async () => {
      const readingId = await seed.insertDoneReading({
        cities: [seed.CITY, { code: "20", name: "Cidade Beta" }],
        totals: [
          {
            city: "Cidade Alfa",
            development: "Residencial Alfa",
            status: "approved",
            count: 2,
          },
          {
            city: "Cidade Beta",
            development: "Jardim Delta",
            status: "approved",
            count: 1,
          },
        ],
      });
      await seed.insertContracts(readingId, [
        [
          51,
          "Residencial Alfa",
          "QD 1 LT 1",
          "Ana Corretora",
          "Bia Atendente",
          "approved",
          "missing_broker",
        ],
      ]);
      await seed.insertContracts(
        readingId,
        [
          [
            61,
            "Jardim Delta",
            "QD 2 LT 1",
            "Caio Corretor",
            "Edu Atendente",
            "approved",
            "missing_buyer",
          ],
        ],
        { city: { code: "20", name: "Cidade Beta" } },
      );
    });

    async function getAs(cookie) {
      const response = await fetch(`${orchestrator.origin}/`, {
        headers: { cookie },
      });
      expect(response.status).toBe(200);
      return response.text();
    }

    test("Sees only the totals of its cities, without Ler agora when it may not search", async () => {
      const { cookie } = await orchestrator.createAuthenticatedUser({
        cities: ["20"],
      });

      const html = await getAs(cookie);

      expect(html).toMatch(/· 1 contrato em 1 empreendimento</);
      expect(html).toContain(">Jardim Delta</h2>");
      expect(html).toContain(
        "1 aprovado sem a assinatura do corretor ou do comprador",
      );
      // Not even in the data the page carries
      expect(html).not.toContain("Residencial Alfa");
      expect(html).not.toContain("Cidade Alfa");
      expect(html).not.toContain("Ler agora");
    });

    test("Is told to ask an administrator when it sees no city", async () => {
      const { cookie } = await orchestrator.createAuthenticatedUser({
        cities: [],
      });

      const html = await getAs(cookie);

      expect(html).toContain(
        "Sua conta ainda não vê nenhuma cidade. Peça a um administrador para liberar as cidades que você confere.",
      );
      expect(html).not.toContain("Jardim Delta");
      expect(html).not.toContain("Posição de");
    });
  });
});
