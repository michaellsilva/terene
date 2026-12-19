import database from "#infra/database.js";
import orchestrator from "#tests/orchestrator.js";
import seed from "#tests/seed.js";

const BETA = { code: "20", name: "Cidade Beta" };

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

async function getPage(path) {
  const response = await fetch(
    `${orchestrator.origin}${path}`,
    await orchestrator.asOperator(),
  );
  expect(response.status).toBe(200);
  return response.text();
}

// The page as an account that may not see the attendants: a new one starts without "Vê atendentes"
async function getPageWithoutReviewers(path) {
  const { cookie } = await orchestrator.createAuthenticatedUser();
  const response = await fetch(`${orchestrator.origin}${path}`, {
    headers: { cookie },
  });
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

describe("GET /relatorios/assinaturas", () => {
  describe("Anonymous user", () => {
    test("Goes to the login, and back here after it", async () => {
      const response = await fetch(
        `${orchestrator.origin}/relatorios/assinaturas?cidade=Cidade+Beta`,
        { redirect: "manual" },
      );

      expect(response.status).toBe(307);
      expect(response.headers.get("location")).toBe(
        "/login?next=%2Frelatorios%2Fassinaturas%3Fcidade%3DCidade%2BBeta",
      );
    });

    test("The old address goes to the tab, with its filters", async () => {
      const response = await fetch(
        `${orchestrator.origin}/assinaturas?cidade=Cidade+Beta`,
        {
          redirect: "manual",
        },
      );

      expect(response.status).toBe(307);
      expect(response.headers.get("location")).toBe(
        "/relatorios/assinaturas?cidade=Cidade%20Beta",
      );
    });
  });

  describe("User without the feature", () => {
    test("Sees that the account may not open the screen", async () => {
      const { user, cookie } = await orchestrator.createAuthenticatedUser();
      await database.query({
        text: "UPDATE users SET features = array_remove(features, 'read:contract') WHERE id = $1;",
        values: [user.id],
      });

      const response = await fetch(
        `${orchestrator.origin}/relatorios/assinaturas`,
        {
          headers: { cookie },
        },
      );
      expect(response.status).toBe(200);

      const html = await response.text();

      expect(html).toContain(
        "Sua conta não tem permissão para ver esta tela. Peça a um administrador.",
      );
      expect(html).not.toContain("Baixar PDF");
    });
  });

  describe("Default user", () => {
    test("With no finished reading", async () => {
      const html = await getPage("/relatorios/assinaturas");

      expect(html).toContain("Nenhuma leitura concluída ainda.");
      expect(html).not.toContain("Baixar PDF");
    });

    test("With approved contracts whose signatures were never checked", async () => {
      const readingId = await seed.insertDoneReading({
        at: "2026-12-04T18:00:00Z",
      });
      await seed.insertContracts(readingId, [
        [
          50,
          "Residencial Alfa",
          "QD 5 LT 1",
          "Ana Corretora",
          null,
          "approved",
        ],
      ]);

      const html = await getPage("/relatorios/assinaturas");

      expect(html).toContain(
        "As assinaturas dos aprovados ainda não foram verificadas.",
      );
      expect(html).not.toContain("Baixar PDF");
    });

    describe("With the signatures of the approved contracts", () => {
      beforeAll(async () => {
        const readingId = await seed.insertDoneReading({
          at: "2026-12-05T18:00:00Z",
          cities: [seed.CITY, BETA],
        });
        await seed.insertContracts(readingId, [
          [
            1,
            "Residencial Alfa",
            "QD 1 LT 1",
            "Ana Corretora",
            "Lia Atendente",
            "approved",
            "missing_buyer",
          ],
          [
            2,
            "Residencial Alfa",
            "QD 1 LT 2",
            "Ana Corretora",
            "Lia Atendente",
            "approved",
            "not_sent",
          ],
          [
            3,
            "Residencial Alfa",
            "QD 1 LT 3",
            "Ana Corretora",
            "Bia Atendente",
            "approved",
            "company_only",
          ],
          [
            4,
            "Residencial Alfa",
            "QD 2 LT 1",
            "Bruno Corretor",
            "Bia Atendente",
            "approved",
            "missing_both",
          ],
          [
            5,
            "Residencial Alfa",
            "QD 2 LT 2",
            "Bruno Corretor",
            "Lia Atendente",
            "approved",
            "signed",
          ],
          [
            6,
            "Residencial Alfa",
            "QD 2 LT 3",
            "Bruno Corretor",
            "Lia Atendente",
            "approved",
            "missing_buyer",
          ],
          [
            7,
            "Residencial Alfa",
            "QD 3 LT 1",
            "Caio Corretor",
            "Lia Atendente",
            "approved",
            "unavailable",
          ],
          [
            8,
            "Residencial Alfa",
            "QD 3 LT 2",
            null,
            "Lia Atendente",
            "approved",
            "missing_buyer",
          ],
          // Approved with a pendência: in the report too, with its status
          [
            9,
            "Residencial Alfa",
            "QD 3 LT 3",
            "Ana Corretora",
            "Lia Atendente",
            "approved_with_pending",
            "missing_buyer",
          ],
          [
            10,
            "Residencial Alfa",
            "QD 4 LT 1",
            "Ana Corretora",
            "Lia Atendente",
            "pending",
          ],
          // Approved after the latest sweep: never checked
          [
            12,
            "Residencial Alfa",
            "QD 4 LT 2",
            "Ana Corretora",
            "Lia Atendente",
            "approved",
          ],
        ]);
        await seed.insertContracts(
          readingId,
          [
            [
              11,
              "Jardim Delta",
              "QD 9 LT 9",
              // As the source system writes many names
              "DANI CORRETORA",
              "Lia Atendente",
              "approved",
              "missing_buyer",
            ],
          ],
          { city: BETA },
        );
        await database.query(`
          INSERT INTO signature_sweeps (status, created_at, started_at, finished_at, reading_finished_at)
          VALUES (
            'done', '2026-12-05T18:10:00Z', '2026-12-05T18:10:00Z', '2026-12-05T18:40:00Z',
            '2026-12-05T18:00:00Z'
          );
        `);
      });

      test("Says how many approved contracts lack a signature, and what they lack", async () => {
        const html = await getPage("/relatorios/assinaturas");
        const text = textOf(html);

        // The tabs of the reports, this one open; on paper the title is the report's own
        expect(html).toMatch(
          /<a (?=[^>]*aria-current="page")[^>]*href="\/relatorios\/assinaturas">Aprovados sem assinatura</,
        );
        expect(text).toContain("Relatórios Aprovados sem assinatura ");
        // On paper the city comes first, in a band over the title
        expect(text).toContain(
          "Sair Todas as cidades Relatórios Aprovados sem assinatura ",
        );
        expect(text).toContain(
          " Resumo Pendências por corretor Aprovados sem assinatura ",
        );

        // 18:00 UTC is 15:00 in Brasília
        expect(text).toContain(
          "Posição de 05/12 às 15h00 · assinaturas de 05/12 às 15h40",
        );
        expect(text).toContain("Todas as cidades · 7 de 11 aprovados");
        expect(text).toContain("Sem assinatura 7 63,6% dos 11 aprovados");
        expect(text).toContain("Falta o comprador 5 o corretor já assinou");
        expect(text).toContain(
          "Não enviado para assinatura 1 sem pedido de assinatura",
        );
        expect(text).toContain(
          "Falta corretor e comprador 1 nenhum dos dois assinou",
        );
        // Only the contracts saved before the broker counted as signed after the buyer have this one
        expect(text).not.toContain("o comprador já assinou");
        // Signed by the broker and the buyer, waiting only for the company: not a pendência, and out of
        // the brokers' lists
        expect(text).toContain(
          "Assinados 2 1 só falta a empresa · 1 finalizado",
        );
        expect(text).not.toContain("QD 1 LT 3");
        expect(text).toContain(
          "Entram os contratos em Aprovado e em Aprovado com pendência. Falta assinatura quando o contrato não foi enviado para assinatura ou quando o corretor ou o comprador não assinou.",
        );
        expect(text).toContain(
          "Mais 2 aprovados sem verificação: ainda não lidos, ou o sistema de origem recusou a consulta.",
        );
        expect(text).toContain(
          "Fonte: leitura de 05/12 às 15h00; assinaturas verificadas em 05/12 às 15h40.",
        );
        expect(html).toContain('href="/api/v1/report-images/signatures"');
        expect(html).not.toContain("Cliente Secreto");
      });

      test("Lists the brokers with the most contracts lacking a signature first", async () => {
        const text = textOf(await getPage("/relatorios/assinaturas"));

        // Lacking, then each state, then the broker's approved contracts
        expect(text).toContain("Ana Corretora 3 2 1 5");
        expect(text).toContain("Bruno Corretor 2 1 1 3");
        expect(text).toContain("Dani Corretora 1 1 1");
        expect(text).toContain("Sem corretor 1 1 1");
        const order = [
          "Ana Corretora 3",
          "Bruno Corretor 2",
          "Dani Corretora 1",
          "Sem corretor 1",
        ].map((row) => text.indexOf(row));
        expect(order).toEqual(
          order.toSorted((first, second) => first - second),
        );
        // A broker whose approved contracts are signed or unchecked is not in the list
        expect(text).not.toContain("Caio Corretor");

        // Each broker opens to their contracts, by what they lack, with the status of each when some are
        // approved with a pendência
        expect(text).toContain(
          "1 Residencial Alfa QD 1 LT 1 Lia Atendente Aprovado Falta o comprador",
        );
        expect(text).toContain(
          "9 Residencial Alfa QD 3 LT 3 Lia Atendente Aprovado com pendência Falta o comprador",
        );
        expect(text).toContain(
          "2 Residencial Alfa QD 1 LT 2 Lia Atendente Aprovado Não enviado para assinatura",
        );
        expect(text.indexOf("6 Residencial Alfa QD 2 LT 3")).toBeLessThan(
          text.indexOf("4 Residencial Alfa QD 2 LT 1"),
        );

        // Each broker prints their sheet alone
        expect(text.match(/Baixar PDF do corretor/g)).toHaveLength(4);

        // The PDF has each broker on a sheet of their own, which says what report it comes from, with the
        // development in the heading when the broker has only one, and the site's columns first
        expect(text).toContain(
          "Todas as cidades Aprovados sem assinatura · posição de 05/12 às 15h00 Ana Corretora 3 contratos sem assinatura de 5 aprovados · Residencial Alfa 2 falta o comprador 1 não enviado para assinatura Código Identificador Atendente Status Assinatura 1 QD 1 LT 1 Lia Atendente Aprovado Falta o comprador",
        );
      });

      test("Leaves the attendants out for an account that may not see them", async () => {
        const html = await getPageWithoutReviewers("/relatorios/assinaturas");
        const text = textOf(html);

        expect(text).toContain(
          "1 Residencial Alfa QD 1 LT 1 Aprovado Falta o comprador",
        );
        // The broker's sheet in the PDF too
        expect(text).toContain(
          "Código Identificador Status Assinatura 1 QD 1 LT 1 Aprovado Falta o comprador",
        );
        // Not on the screen nor in the data the page carries
        expect(html).not.toMatch(/atendente/i);
      });

      test("Keeps the contracts of one city", async () => {
        const html = await getPage(
          "/relatorios/assinaturas?cidade=Cidade+Beta",
        );
        const text = textOf(html);

        expect(text).toContain(
          "Posição de 05/12 às 15h00 · assinaturas de 05/12 às 15h40",
        );
        expect(text).toContain("Cidade Beta · 1 de 1 aprovado");
        // One development and only Aprovado: no column for either
        expect(text).toContain("11 QD 9 LT 9 Lia Atendente Falta o comprador");
        // A name in capitals reads as "Nome Sobrenome", on the screen and on the sheet
        expect(text).toContain(
          "Dani Corretora 1 contrato sem assinatura de 1 aprovado · Jardim Delta",
        );
        expect(text).not.toContain("DANI CORRETORA");
        expect(text).not.toContain("Ana Corretora");
        expect(html).toContain(
          'href="/api/v1/report-images/signatures?city=Cidade+Beta"',
        );
      });
    });
  });

  describe("User limited to some cities", () => {
    test("Sees only the contracts of its cities", async () => {
      const { cookie } = await orchestrator.createAuthenticatedUser({
        cities: ["20"],
      });

      const response = await fetch(
        `${orchestrator.origin}/relatorios/assinaturas`,
        {
          headers: { cookie },
        },
      );
      expect(response.status).toBe(200);

      const text = textOf(await response.text());

      expect(text).toContain("Todas as cidades · 1 de 1 aprovado");
      expect(text).toContain("Dani Corretora");
      expect(text).not.toContain("Ana Corretora");
      expect(text).not.toContain("Cidade Alfa");
    });

    test("Is told to ask an administrator when it sees no city", async () => {
      const { cookie } = await orchestrator.createAuthenticatedUser({
        cities: [],
      });

      const response = await fetch(
        `${orchestrator.origin}/relatorios/assinaturas`,
        {
          headers: { cookie },
        },
      );
      const html = await response.text();

      expect(html).toContain(
        "Sua conta ainda não vê nenhuma cidade. Peça a um administrador para liberar as cidades que você confere.",
      );
      expect(html).not.toContain("Dani Corretora");
    });
  });
});
