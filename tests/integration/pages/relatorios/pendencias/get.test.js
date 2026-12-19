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

// What the chat of a contract still has open: requests from the reviewer and lists of the automatic one
function pendency(...items) {
  return { items, automatic: null, last_message: null };
}

function request(at) {
  return {
    kind: "request",
    field: "Dados Pessoais › Estado Civil",
    description: "ANEXAR CERTIDÃO DE NASCIMENTO",
    status: "open",
    from: "reviewer",
    at,
  };
}

describe("GET /relatorios/pendencias", () => {
  describe("Anonymous user", () => {
    test("Goes to the login, and back here after it", async () => {
      const response = await fetch(
        `${orchestrator.origin}/relatorios/pendencias?cidade=Cidade+Beta`,
        { redirect: "manual" },
      );

      expect(response.status).toBe(307);
      expect(response.headers.get("location")).toBe(
        "/login?next=%2Frelatorios%2Fpendencias%3Fcidade%3DCidade%2BBeta",
      );
    });

    test("The old address goes to the tab, with its filters", async () => {
      const response = await fetch(
        `${orchestrator.origin}/pendencias?cidade=Cidade+Beta`,
        {
          redirect: "manual",
        },
      );

      expect(response.status).toBe(307);
      expect(response.headers.get("location")).toBe(
        "/relatorios/pendencias?cidade=Cidade%20Beta",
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
        `${orchestrator.origin}/relatorios/pendencias`,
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
      const html = await getPage("/relatorios/pendencias");

      expect(html).toContain("Nenhuma leitura concluída ainda.");
      expect(html).not.toContain("Baixar PDF");
    });

    describe("With the contracts of a reading", () => {
      beforeAll(async () => {
        const readingId = await seed.insertDoneReading({
          at: "2026-12-05T18:00:00Z",
          cities: [seed.CITY, BETA],
        });
        await seed.insertContracts(readingId, [
          [
            1,
            "Residencial Alfa",
            "QD 01 LT 01",
            "Ana Corretora",
            "Lia Atendente",
            "pending",
            null,
            pendency(request("2026-12-01T15:00:00.000Z"), {
              kind: "missing",
              text: "Comprovante de endereço",
              from: "automatic",
              at: "2026-12-04T12:00:00.000Z",
            }),
          ],
          [
            2,
            "Residencial Alfa",
            "QD 01 LT 02",
            "Ana Corretora",
            "Lia Atendente",
            "approved_with_pending",
            null,
            pendency({
              kind: "signature",
              role: "buyer",
              from: "automatic",
              at: "2026-12-05T10:00:00.000Z",
            }),
          ],
          [
            3,
            "Residencial Alfa",
            "QD 01 LT 03",
            "Ana Corretora",
            "Bia Atendente",
            "pending",
            null,
            pendency(),
          ],
          [
            4,
            "Residencial Alfa",
            "QD 02 LT 01",
            "Bruno Corretor",
            "Bia Atendente",
            "pending",
            null,
            { items: null },
          ],
          // 22h30 of 04/12 in Brasília, already 05/12 in UTC
          [
            5,
            "Residencial Alfa",
            "QD 02 LT 02",
            null,
            "Bia Atendente",
            "pending",
            null,
            pendency(request("2026-12-05T01:30:00.000Z")),
          ],
          [
            6,
            "Residencial Alfa",
            "QD 03 LT 01",
            "Caio Corretor",
            "Bia Atendente",
            "approved",
            "signed",
          ],
        ]);
        await seed.insertContracts(
          readingId,
          [
            [
              7,
              "Jardim Delta",
              "QD 9 LT 9",
              // As the source system writes many names
              "DANI CORRETORA",
              "Lia Atendente",
              "pending",
              null,
              pendency(request("2026-12-03T15:00:00.000Z")),
            ],
          ],
          { city: BETA },
        );
      });

      test("Says what the contracts wait for, per broker, from the one with the most", async () => {
        const html = await getPage("/relatorios/pendencias");
        const text = textOf(html);

        // The tabs of the reports, this one open; on paper the title is the report's own
        expect(html).toMatch(
          /<a (?=[^>]*aria-current="page")[^>]*href="\/relatorios\/pendencias">Pendências por corretor</,
        );
        expect(text).toContain("Relatórios Pendências por corretor ");
        // On paper the city comes first, in a band over the title
        expect(text).toContain(
          "Sair Todas as cidades Relatórios Pendências por corretor ",
        );
        expect(text).toContain(
          " Resumo Pendências por corretor Aprovados sem assinatura ",
        );

        // 18:00 UTC is 15:00 in Brasília, and the approved contract stays out
        expect(text).toContain("Posição de 05/12 às 15h00");
        expect(text).toContain(
          "Todas as cidades · 6 contratos de 3 corretores",
        );
        expect(text).toContain(
          "Cadastro ou documento 3 50,0% · corrigir e reenviar",
        );
        expect(text).toContain("Só assinatura 1 16,7% · colher assinaturas");
        expect(text).toContain(
          "Nada em aberto no chat 1 16,7% · conferir o card",
        );
        expect(text).toContain(
          "Chat não lido 1 16,7% · esperando a leitura do chat",
        );

        // The most contracts first, then the one open the longest, and the ones without a broker last
        expect(text).toContain("Ana Corretora 3 1 1 1 4 dias");
        expect(text).toContain("Dani Corretora 1 1 2 dias");
        expect(text).toContain("Bruno Corretor 1 1 –");
        expect(text).toContain("Sem corretor 1 1 1 dia");
        const order = [
          "Ana Corretora 3",
          "Dani Corretora 1",
          "Bruno Corretor 1",
          "Sem corretor 1",
        ].map((row) => text.indexOf(row));
        expect(order).toEqual(
          order.toSorted((first, second) => first - second),
        );

        // Each broker prints their sheet alone
        expect(text.match(/Baixar PDF do corretor/g)).toHaveLength(4);

        expect(html).not.toContain("Caio Corretor");
        expect(html).not.toContain("Cliente Secreto");
        expect(html).toContain('href="/api/v1/report-images/pendencies"');
      });

      test("Opens each broker to their contracts, from the one open the longest", async () => {
        const text = textOf(await getPage("/relatorios/pendencias"));

        // Days as Brasília counts them, since the oldest request still open in the chat
        expect(text).toContain(
          "1 Residencial Alfa QD 01 LT 01 Lia Atendente 4 dias",
        );
        expect(text).toContain(
          "2 Residencial Alfa QD 01 LT 02 Lia Atendente hoje",
        );
        expect(text).toContain(
          "3 Residencial Alfa QD 01 LT 03 Bia Atendente –",
        );
        expect(text).toContain(
          "5 Residencial Alfa QD 02 LT 02 Bia Atendente 1 dia",
        );
        expect(text.indexOf("1 Residencial Alfa QD 01 LT 01")).toBeLessThan(
          text.indexOf("2 Residencial Alfa QD 01 LT 02"),
        );
        expect(text.indexOf("2 Residencial Alfa QD 01 LT 02")).toBeLessThan(
          text.indexOf("3 Residencial Alfa QD 01 LT 03"),
        );

        // No status column: Com pendência and Aprovado com pendência are chased the same way
        expect(text).not.toContain("Com pend.");
        expect(text).not.toContain("Aprov. c/ pend.");

        // The PDF has each broker on a sheet of their own, which says what report it comes from, with the
        // development in the heading when the broker has only one, and the site's columns first
        expect(text).toContain(
          "Todas as cidades Pendências por corretor · posição de 05/12 às 15h00 Ana Corretora 3 contratos · mais antiga há 4 dias · Residencial Alfa 1 cadastro ou documento 1 só assinatura 1 nada em aberto no chat Código Identificador Atendente Aberta há Pendência 1 QD 01 LT 01 Lia Atendente 4 dias",
        );
        expect(text).toContain(
          "Todas as cidades Pendências por corretor · posição de 05/12 às 15h00 Bruno Corretor 1 contrato · Residencial Alfa 1 chat não lido Código",
        );
      });

      test("Leaves the attendants out for an account that may not see them", async () => {
        const html = await getPageWithoutReviewers("/relatorios/pendencias");
        const text = textOf(html);

        expect(text).toContain("1 Residencial Alfa QD 01 LT 01 4 dias");
        // The broker's sheet in the PDF too
        expect(text).toContain(
          "Código Identificador Aberta há Pendência 1 QD 01 LT 01 4 dias",
        );
        // Not on the screen nor in the data the page carries
        expect(html).not.toMatch(/atendente/i);
      });

      test("Keeps the contracts of one city", async () => {
        const html = await getPage("/relatorios/pendencias?cidade=Cidade+Beta");
        const text = textOf(html);

        expect(text).toContain("Posição de 05/12 às 15h00");
        expect(text).toContain("Cidade Beta · 1 contrato de 1 corretor");
        expect(text).toContain("Dani Corretora 1 1 2 dias");
        // One development: no column for it
        expect(text).toContain("7 QD 9 LT 9 Lia Atendente 2 dias");
        expect(text).not.toContain("Ana Corretora");
        // A name in capitals reads as "Nome Sobrenome", on the screen and on the sheet
        expect(text).toContain(
          "Dani Corretora 1 contrato · mais antiga há 2 dias",
        );
        expect(text).not.toContain("DANI CORRETORA");
        expect(html).toContain(
          'href="/api/v1/report-images/pendencies?city=Cidade+Beta"',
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
        `${orchestrator.origin}/relatorios/pendencias`,
        {
          headers: { cookie },
        },
      );
      expect(response.status).toBe(200);

      const text = textOf(await response.text());

      expect(text).toContain("Todas as cidades · 1 contrato de 1 corretor");
      expect(text).toContain("Dani Corretora");
      expect(text).not.toContain("Ana Corretora");
      expect(text).not.toContain("Cidade Alfa");
    });

    test("Is told to ask an administrator when it sees no city", async () => {
      const { cookie } = await orchestrator.createAuthenticatedUser({
        cities: [],
      });

      const response = await fetch(
        `${orchestrator.origin}/relatorios/pendencias`,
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

  describe("Starting at the launch of each city", () => {
    beforeAll(async () => {
      const readingId = await seed.insertDoneReading({
        at: "2026-12-06T18:00:00Z",
        cities: [{ ...seed.CITY, launchDate: "2026-12-04" }],
      });
      await seed.insertContracts(
        readingId,
        [
          [
            81,
            "Residencial Alfa",
            "QD 1 LT 1",
            "Ana Corretora",
            null,
            "pending",
            null,
            pendency(request("2026-12-05T15:00:00.000Z")),
          ],
        ],
        { sentAt: "2026-12-03T13:00:00Z" },
      );
      await seed.insertContracts(
        readingId,
        [
          [
            82,
            "Residencial Alfa",
            "QD 1 LT 2",
            "Caio Corretor",
            null,
            "pending",
            null,
            pendency(request("2026-12-05T15:00:00.000Z")),
          ],
        ],
        { sentAt: "2026-12-04T13:00:00Z" },
      );
    });

    test("Leaves out the contracts sent before the launch", async () => {
      const text = textOf(await getPage("/relatorios/pendencias"));

      expect(text).toContain("Posição de 06/12 às 15h00");
      expect(text).toContain("Todas as cidades · 1 contrato de 1 corretor");
      expect(text).toContain("Caio Corretor");
      expect(text).not.toContain("Ana Corretora");
      expect(text).not.toContain("lançamento");
    });
  });

  describe("Printed as a PDF", () => {
    beforeAll(async () => {
      const readingId = await seed.insertDoneReading({
        at: "2026-12-07T18:00:00Z",
      });
      await seed.insertContracts(readingId, [
        [
          91,
          "Residencial Alfa",
          "QD 1 LT 1",
          "Ana Corretora",
          null,
          "pending",
          null,
          pendency(
            ...[
              "Comprovante de endereço",
              "Comprovante de renda",
              "Certidão de casamento",
              "Ficha cadastral",
            ].map((text) => ({
              kind: "missing",
              text,
              from: "automatic",
              at: "2026-12-06T12:00:00.000Z",
            })),
          ),
        ],
      ]);
    });

    test("Lists on the sheet the items the screen opens with a click", async () => {
      const text = textOf(await getPage("/relatorios/pendencias"));
      const items =
        "Falta: comprovante de endereço; comprovante de renda; certidão de casamento; ficha cadastral";

      expect(text).toContain(`Falta: 4 itens ver itens ${items}`);
      expect(text).toContain(`Falta: 4 itens ${items}`);
      expect(text.match(/ver itens/g)).toHaveLength(1);
    });
  });
});
