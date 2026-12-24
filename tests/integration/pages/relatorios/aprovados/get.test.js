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

async function getPageAs(account, path = "/relatorios/aprovados") {
  const { cookie } = await orchestrator.createAuthenticatedUser(account);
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

// An approved contract for seed.insertContracts
function approved(code, signature, approval, { ...rest } = {}) {
  return [
    code,
    rest.development ?? "Residencial Alfa",
    `QD 1 LT ${code}`,
    rest.broker ?? "Ana Corretora",
    "Lia Atendente",
    rest.status ?? "approved",
    signature,
    null,
    null,
    approval,
  ];
}

describe("GET /relatorios/aprovados", () => {
  describe("Anonymous user", () => {
    test("Goes to the login, and back here after it", async () => {
      const response = await fetch(
        `${orchestrator.origin}/relatorios/aprovados?dia=2026-12-05`,
        { redirect: "manual" },
      );

      expect(response.status).toBe(307);
      expect(response.headers.get("location")).toBe(
        "/login?next=%2Frelatorios%2Faprovados%3Fdia%3D2026-12-05",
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
        `${orchestrator.origin}/relatorios/aprovados`,
        { headers: { cookie } },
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
      const html = await getPage("/relatorios/aprovados");

      expect(html).toContain("Nenhuma leitura concluída ainda.");
      expect(html).not.toContain("Baixar PDF");
    });

    test("With approved contracts whose integration was never seen", async () => {
      const readingId = await seed.insertDoneReading({
        at: "2026-12-04T18:00:00Z",
      });
      await seed.insertContracts(readingId, [
        approved(50, "signed", { since: "2026-12-04T14:00:00Z" }),
      ]);

      const html = await getPage("/relatorios/aprovados");

      expect(html).toContain(
        "A integração dos aprovados ainda não foi verificada.",
      );
      expect(html).not.toContain("Baixar PDF");
    });

    describe("With the approved contracts of two cities", () => {
      beforeAll(async () => {
        const readingId = await seed.insertDoneReading({
          at: "2026-12-05T18:00:00Z",
          cities: [seed.CITY, { ...BETA, launchDate: "2026-11-30" }],
        });
        const seenAt = "2026-12-05T18:10:00Z";
        await seed.insertContracts(
          readingId,
          [
            approved(1, "signed", {
              since: "2026-12-05T15:00:00Z",
              integration: "none",
            }),
            // 02:30 UTC of 05/12 is still 04/12 in Brasília
            approved(2, "missing_buyer", {
              since: "2026-12-05T02:30:00Z",
              integration: "undone",
            }),
            approved(3, "signed", {
              since: "2026-12-05T14:00:00Z",
              integration: "integrated",
            }),
            approved(
              4,
              "not_sent",
              { since: "2026-12-05T13:00:00Z", integration: "none" },
              { status: "approved_with_pending", broker: "Bruno Corretor" },
            ),
            // Approved after the sweep looked
            approved(5, "signed", {
              since: "2026-12-05T18:20:00Z",
              integration: "none",
            }),
            // The source does not say when it was approved
            approved(6, "signed", { integration: "none" }),
            approved(
              7,
              "signed",
              { since: "2026-12-05T14:00:00Z", integration: "none" },
              { status: "pending" },
            ),
          ],
          { seenAt },
        );
        await seed.insertContracts(
          readingId,
          [
            approved(
              21,
              "company_only",
              { since: "2026-12-04T15:00:00Z", integration: "none" },
              // As the source system writes many names
              { development: "Jardim Delta", broker: "DANI CORRETORA" },
            ),
            approved(
              22,
              "signed",
              { since: "2026-12-04T16:00:00Z", integration: "integrated" },
              { development: "Jardim Delta" },
            ),
          ],
          { city: BETA, seenAt },
        );
        // Sent before the launch of its city: out of every report
        await seed.insertContracts(
          readingId,
          [
            approved(
              23,
              "signed",
              { since: "2026-12-05T15:00:00Z", integration: "none" },
              { development: "Jardim Delta" },
            ),
          ],
          { city: BETA, seenAt, sentAt: "2026-11-20T13:00:00Z" },
        );
        await database.query(`
          INSERT INTO signature_sweeps (status, created_at, started_at, finished_at, reading_finished_at)
          VALUES (
            'done', '2026-12-05T18:10:00Z', '2026-12-05T18:10:00Z', '2026-12-05T18:40:00Z',
            '2026-12-05T18:00:00Z'
          );
        `);
      });

      test("Says how many are in the ERP, day by day and per city", async () => {
        const html = await getPage("/relatorios/aprovados");
        const text = textOf(html);

        expect(html).toMatch(
          /<a (?=[^>]*aria-current="page")[^>]*href="\/relatorios\/aprovados">Aprovados por dia</,
        );
        // 18:00 UTC is 15:00 in Brasília
        expect(text).toContain(
          "Posição de 05/12 às 15h00 · integração de 05/12 às 15h10",
        );
        expect(text).toContain(
          "Todas as cidades · todos os dias · 5 de 8 sem integração",
        );
        expect(text).toContain(
          "Sem integração 5 62,5% · 1 com a integração desfeita",
        );
        expect(text).toContain("Integrados 2 25,0%");
        expect(text).toContain("Ainda não verificados 1 ");
        expect(text).toContain("Aprovados 8 Todas as cidades");
        // By the day in Brasília, the oldest first
        expect(text).toContain("04/12 sex");
        expect(html).toContain(
          'aria-label="04/12: Integrados 1, Sem integração 2"',
        );
        expect(html).toContain(
          'aria-label="05/12: Integrados 1, Sem integração 2, Ainda não verificados 1"',
        );
        // Integrated, out, not checked and approved, the city with the most to send first
        expect(text).toContain(
          "Cidade Alfa 1 4 1 6 Cidade Beta 1 1 – 2 Total 2 5 1 8",
        );
        expect(text).toContain(
          "1 aprovado está sem o dia da aprovação e não entra nos dias.",
        );
        // A PDF, and no image
        expect(html).toContain("Baixar PDF");
        expect(html).not.toContain("Baixar imagem");
        expect(html).not.toContain("Cliente Secreto");
      });

      test("Lists the ones out of the ERP per city, the ones approved the longest ago first", async () => {
        const text = textOf(await getPage("/relatorios/aprovados"));

        expect(text).toContain(
          "Cidade Alfa · 4 Código Empreendimento Identificador Corretor Atendente Aprovado em Integração Assinatura",
        );
        expect(text).toContain(
          [
            "2 Residencial Alfa QD 1 LT 2 Ana Corretora Lia Atendente 04/12 às 23h30 Integração desfeita Falta o comprador",
            "4 Residencial Alfa QD 1 LT 4 Bruno Corretor Lia Atendente 05/12 às 10h00 Sem integração Não enviado para assinatura",
            "1 Residencial Alfa QD 1 LT 1 Ana Corretora Lia Atendente 05/12 às 12h00 Sem integração Assinado",
            "6 Residencial Alfa QD 1 LT 6 Ana Corretora Lia Atendente – Sem integração Assinado",
          ].join(" "),
        );
        expect(text).toContain(
          "21 Jardim Delta QD 1 LT 21 Dani Corretora Lia Atendente 04/12 às 12h00 Sem integração Só falta a empresa",
        );
        // In the ERP, approved after the last look, not approved, and from before the launch
        for (const unit of ["LT 3", "LT 5", "LT 7", "LT 22", "LT 23"]) {
          expect(text).not.toContain(`QD 1 ${unit} `);
        }
      });

      test("Filters by the day of the approval, by city and by development", async () => {
        const day = textOf(
          await getPage("/relatorios/aprovados?dia=2026-12-05"),
        );

        // The one approved at 23:30 of the day before stays out, and so does the one without a day
        expect(day).toContain(
          "Todas as cidades · aprovados em 05/12 · 2 de 4 sem integração",
        );
        expect(day).toContain("Aprovados em 05/12 4 ");
        expect(day).not.toContain("QD 1 LT 2 ");
        expect(day).not.toContain("QD 1 LT 6 ");
        expect(day).not.toContain("Por dia de aprovação");
        // None was undone: no column to say the same of every row
        expect(day).not.toContain("Integração Assinatura");

        const html = await getPage("/relatorios/aprovados?cidade=Cidade+Beta");
        const city = textOf(html);

        expect(city).toContain(
          "Cidade Beta · todos os dias · 1 de 2 sem integração",
        );
        // One city and one development: neither repeats in the list
        expect(city).toContain(
          "21 QD 1 LT 21 Dani Corretora Lia Atendente 04/12 às 12h00 Só falta a empresa",
        );
        expect(city).not.toContain("Por cidade");
        expect(html).toMatch(
          /<title[^>]*>Aprovados por dia · Cidade Beta · 05-12-2026<\/title>/,
        );
      });

      test("Shows every day when no contract was approved in the one of the address", async () => {
        const text = textOf(
          await getPage("/relatorios/aprovados?dia=2026-01-01"),
        );

        expect(text).toContain(
          "Todas as cidades · todos os dias · 5 de 8 sem integração",
        );
      });

      test("Leaves the attendant out for an account that may not see them", async () => {
        const html = await getPageAs();

        expect(textOf(html)).toContain(
          "QD 1 LT 1 Ana Corretora 05/12 às 12h00",
        );
        expect(html).not.toContain("Atendente");
      });
    });
  });

  describe("User limited to some cities", () => {
    test("Sees only the contracts of its cities", async () => {
      const text = textOf(await getPageAs({ cities: ["20"] }));

      expect(text).toContain(
        "Todas as cidades · todos os dias · 1 de 2 sem integração",
      );
      expect(text).toContain("Dani Corretora");
      expect(text).not.toContain("Bruno Corretor");
      expect(text).not.toContain("Cidade Alfa");
    });

    test("Is told to ask an administrator when it sees no city", async () => {
      const html = await getPageAs({ cities: [] });

      expect(html).toContain(
        "Sua conta ainda não vê nenhuma cidade. Peça a um administrador para liberar as cidades que você confere.",
      );
      expect(html).not.toContain("Dani Corretora");
    });
  });
});
