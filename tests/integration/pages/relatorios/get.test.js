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

describe("GET /relatorios", () => {
  describe("Anonymous user", () => {
    test("Goes to the login, and back here after it", async () => {
      const response = await fetch(
        `${orchestrator.origin}/relatorios?envio=2026-12-04`,
        { redirect: "manual" },
      );

      expect(response.status).toBe(307);
      expect(response.headers.get("location")).toBe(
        "/login?next=%2Frelatorios%3Fenvio%3D2026-12-04",
      );
    });

    test("The old address goes to the tab, with its filters", async () => {
      const response = await fetch(
        `${orchestrator.origin}/relatorio?envio=2026-12-04`,
        {
          redirect: "manual",
        },
      );

      expect(response.status).toBe(307);
      expect(response.headers.get("location")).toBe(
        "/relatorios?envio=2026-12-04",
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

      const response = await fetch(`${orchestrator.origin}/relatorios`, {
        headers: { cookie },
      });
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
      const html = await getPage("/relatorios");

      expect(html).toContain("Nenhuma leitura concluída ainda.");
      expect(html).not.toContain("Baixar PDF");
    });

    describe("With the contracts of a reading", () => {
      beforeAll(async () => {
        const readingId = await seed.insertDoneReading({
          at: "2026-12-05T18:00:00Z",
          cities: [seed.CITY, BETA],
        });
        await seed.insertContracts(
          readingId,
          [
            [
              1,
              "Residencial Alfa",
              "QD 1 LT 1",
              "Ana Corretora",
              "Lia Atendente",
              "approved",
            ],
            [
              2,
              "Residencial Alfa",
              "QD 1 LT 2",
              "Ana Corretora",
              "Bia Atendente",
              "approved",
            ],
            [
              3,
              "Residencial Alfa",
              "QD 1 LT 3",
              "Bruno Corretor",
              "Lia Atendente",
              "pending",
            ],
            [
              9,
              "Residencial Alfa",
              "QD 1 LT 9",
              "Bruno Corretor",
              "Lia Atendente",
              "cancelled",
            ],
          ],
          { sentAt: "2026-12-04T13:00:00Z" },
        );
        await seed.insertContracts(
          readingId,
          [
            [
              4,
              "Residencial Alfa",
              "QD 2 LT 1",
              "Ana Corretora",
              null,
              "in_review",
            ],
            [
              5,
              "Residencial Alfa",
              "QD 2 LT 2",
              null,
              "Lia Atendente",
              "approved",
            ],
          ],
          { sentAt: "2026-12-05T12:00:00Z" },
        );
        // 23h of 03/12 in Brasília, already 04/12 in UTC
        await seed.insertContracts(
          readingId,
          [
            [
              6,
              "Residencial Alfa",
              "QD 3 LT 1",
              "Bruno Corretor",
              null,
              "awaiting",
            ],
          ],
          { sentAt: "2026-12-04T02:00:00Z" },
        );
        await seed.insertContracts(
          readingId,
          [
            [
              8,
              "Jardim Delta",
              "QD 9 LT 9",
              "Dani Corretora",
              "Lia Atendente",
              "approved",
            ],
          ],
          { city: BETA, sentAt: "2026-12-05T12:00:00Z" },
        );
      });

      test("Sums up the statuses, the sending days, the attendants and the brokers", async () => {
        const html = await getPage("/relatorios");
        const text = textOf(html);

        // The tabs of the reports, this one open; on paper the title is the report's own
        expect(html).toMatch(
          /<a (?=[^>]*aria-current="page")[^>]*href="\/relatorios">Resumo</,
        );
        expect(text).toContain("Relatórios Relatório da conferência ");
        // On paper the city comes first, in a band over the title
        expect(text).toContain(
          "Sair Todas as cidades Relatórios Relatório da conferência ",
        );
        expect(text).toContain(
          " Resumo Pendências por corretor Aprovados sem assinatura ",
        );

        // 18:00 UTC is 15:00 in Brasília, and the cancelled contract stays out
        expect(text).toContain("Posição de 05/12 às 15h00");
        expect(text).toContain(
          "Todas as cidades · todos os envios · 7 contratos",
        );
        expect(text).toContain("Contratos 7 Todos os empreendimentos");
        expect(text).toContain("Aprovado 4 57,1%");
        expect(text).toContain("Com pendência 1 14,3%");
        expect(text).toContain("Aguardando conferência 1 14,3%");

        // Each day as Brasília sees it, the newest first in the list and the oldest first in the chart
        expect(text).toContain(
          "Envio Todos os envios Todos os envios 7 05/12 3",
        );
        expect(html).toMatch(
          choice("/relatorios", "Todos os envios", 7, { current: true }),
        );
        expect(html).toMatch(
          choice("/relatorios?envio=2026-12-05", "05/12", 3),
        );
        expect(html).toMatch(
          choice("/relatorios?envio=2026-12-04", "04/12", 3),
        );
        expect(html).toMatch(
          choice("/relatorios?envio=2026-12-03", "03/12", 1),
        );
        expect(text.indexOf("03/12 qui")).toBeLessThan(
          text.indexOf("04/12 sex"),
        );
        expect(text.indexOf("04/12 sex")).toBeLessThan(
          text.indexOf("05/12 sáb"),
        );

        // A column per status the contracts have, and the ones without a name last
        expect(text).toContain(
          "Atendente Aprovado Com pend. Em conf. Aguard. conf. Total",
        );
        expect(text).toContain("Lia Atendente 3 1 – – 4");
        expect(text).toContain("Bia Atendente 1 – – – 1");
        expect(text).toContain("Sem atendente – – 1 1 2");
        expect(text.indexOf("Bia Atendente 1")).toBeLessThan(
          text.indexOf("Sem atendente"),
        );
        expect(text).toContain("Ana Corretora 2 – 1 – 3");
        expect(text).toContain("Bruno Corretor – 1 – 1 2");
        expect(text).toContain("Total 4 1 1 1 7");
        expect(text.indexOf("Dani Corretora 1")).toBeLessThan(
          text.indexOf("Sem corretor 1"),
        );

        // The way to the PDF and the image, never the client
        expect(html).toContain("Baixar PDF");
        expect(html).toContain('href="/api/v1/report-images/summary"');
        expect(html).not.toContain("Cliente Secreto");
      });

      test("Leaves the attendants out for an account that may not see them", async () => {
        const html = await getPageWithoutReviewers("/relatorios");
        const text = textOf(html);

        expect(text).toContain("Ana Corretora 2 – 1 – 3");
        expect(text).not.toContain("Por atendente");
        // Not on the screen nor in the data the page carries
        expect(html).not.toMatch(/atendente/i);
      });

      test("Keeps the contracts sent on one day", async () => {
        const html = await getPage("/relatorios?envio=2026-12-04");
        const text = textOf(html);

        expect(text).toContain("Posição de 05/12 às 15h00");
        expect(text).toContain(
          "Todas as cidades · enviados em 04/12 · 3 contratos",
        );
        expect(text).toContain("Enviados em 04/12 3");
        expect(html).toMatch(choice("/relatorios", "Todos os envios", 7));
        expect(html).toMatch(
          choice("/relatorios?envio=2026-12-04", "04/12", 3, { current: true }),
        );
        // The day stays when a city is chosen
        expect(html).toMatch(
          choice(
            "/relatorios?cidade=Cidade+Beta&amp;envio=2026-12-04",
            "Cidade Beta",
            1,
          ),
        );
        expect(html).not.toContain("Envios por dia");
        expect(text).toContain("Lia Atendente 1 1 2");
        expect(html).toContain(
          'href="/api/v1/report-images/summary?day=2026-12-04"',
        );

        // A day without contracts shows all of them
        const unknown = textOf(await getPage("/relatorios?envio=2026-11-01"));
        expect(unknown).toContain("todos os envios");
      });

      test("Keeps the contracts of one city, and the day along", async () => {
        const html = await getPage("/relatorios?cidade=Cidade+Beta");
        const text = textOf(html);

        expect(text).toContain("Posição de 05/12 às 15h00");
        expect(text).toContain("Cidade Beta · todos os envios · 1 contrato");
        expect(html).toMatch(choice("/relatorios", "Todas as cidades", 7));
        expect(html).toMatch(
          choice("/relatorios?cidade=Cidade+Beta", "Cidade Beta", 1, {
            current: true,
          }),
        );
        expect(text).toContain("Dani Corretora 1 1");
        expect(text).not.toContain("Ana Corretora");
        expect(html).toContain(
          'href="/api/v1/report-images/summary?city=Cidade+Beta"',
        );
      });
    });
  });

  describe("User limited to some cities", () => {
    test("Sees only the contracts of its cities", async () => {
      const { cookie } = await orchestrator.createAuthenticatedUser({
        cities: ["20"],
      });

      const response = await fetch(`${orchestrator.origin}/relatorios`, {
        headers: { cookie },
      });
      expect(response.status).toBe(200);

      const text = textOf(await response.text());

      expect(text).toContain("Todas as cidades · todos os envios");
      expect(text).toContain("1 contrato");
      expect(text).toContain("Dani Corretora");
      expect(text).not.toContain("Ana Corretora");
      expect(text).not.toContain("Cidade Alfa");
    });

    test("Is told to ask an administrator when it sees no city", async () => {
      const { cookie } = await orchestrator.createAuthenticatedUser({
        cities: [],
      });

      const response = await fetch(`${orchestrator.origin}/relatorios`, {
        headers: { cookie },
      });
      const html = await response.text();

      expect(html).toContain(
        "Sua conta ainda não vê nenhuma cidade. Peça a um administrador para liberar as cidades que você confere.",
      );
      expect(html).not.toContain("Baixar PDF");
      expect(html).not.toContain("Dani Corretora");
    });
  });

  describe("Starting at the launch of each city", () => {
    beforeAll(async () => {
      const readingId = await seed.insertDoneReading({
        at: "2026-12-06T18:00:00Z",
        cities: [{ ...seed.CITY, launchDate: "2026-12-04" }, BETA],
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
            "approved",
          ],
        ],
        { sentAt: "2026-12-03T13:00:00Z" },
      );
      // 23h of 03/12 in Brasília, already 04/12 in UTC: before the launch
      await seed.insertContracts(
        readingId,
        [
          [
            82,
            "Residencial Alfa",
            "QD 1 LT 2",
            "Bruno Corretor",
            null,
            "approved",
          ],
        ],
        { sentAt: "2026-12-04T02:00:00Z" },
      );
      await seed.insertContracts(
        readingId,
        [
          [
            83,
            "Residencial Alfa",
            "QD 1 LT 3",
            "Caio Corretor",
            null,
            "approved",
          ],
        ],
        { sentAt: "2026-12-04T13:00:00Z" },
      );
      // A city without a launch date keeps every contract
      await seed.insertContracts(
        readingId,
        [[84, "Jardim Delta", "QD 9 LT 9", "Dani Corretora", null, "approved"]],
        { city: BETA, sentAt: "2026-11-20T13:00:00Z" },
      );
    });

    test("Leaves out the contracts sent before the launch", async () => {
      const html = await getPage("/relatorios?cidade=Cidade+Alfa");
      const text = textOf(html);

      expect(text).toContain("Posição de 06/12 às 15h00");
      expect(text).toContain("Cidade Alfa · todos os envios · 1 contrato");
      expect(text).toContain("Caio Corretor");
      expect(text).not.toContain("Ana Corretora");
      expect(text).not.toContain("Bruno Corretor");
      expect(html).not.toContain("envio=2026-12-03");
      // The page keeps to the numbers: it does not say where each city starts
      expect(text).not.toContain("lançamento");
    });

    test("Keeps every contract of a city without a launch date", async () => {
      const text = textOf(await getPage("/relatorios"));

      expect(text).toContain("Posição de 06/12 às 15h00");
      expect(text).toContain(
        "Todas as cidades · todos os envios · 2 contratos",
      );
      expect(text).toContain("Dani Corretora");
    });
  });
});
