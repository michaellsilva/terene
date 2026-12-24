import database from "#infra/database.js";
import authorization from "#models/authorization.js";
import orchestrator from "#tests/orchestrator.js";
import seed from "#tests/seed.js";

const BETA = { code: "20", name: "Cidade Beta" };
const CLEAR = { verdict: "clear" };
const NO_SECOND_ADDRESS = { kind: "second_address", state: "blank" };
const request = (field, description) => ({
  kind: "request",
  field,
  description,
  status: "open",
  from: "reviewer",
  at: "2026-12-01T15:00:00.000Z",
});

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

// "14/12", today in Brasília or so many days before
function dayBefore(days) {
  return new Intl.DateTimeFormat("pt-BR", {
    timeZone: "America/Sao_Paulo",
    day: "2-digit",
    month: "2-digit",
  }).format(Date.now() - days * 86_400_000);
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

    test("A link with the filters of the list to choose from goes to its tab", async () => {
      for (const query of ["status=pending", "parecer=unknown"]) {
        const response = await fetch(`${orchestrator.origin}/bot?${query}`, {
          redirect: "manual",
        });

        expect(response.status).toBe(307);
        expect(response.headers.get("location")).toBe(`/bot/conferir?${query}`);
      }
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

      expect(text).toContain("Painel Conferir Parecer Auditoria dos aprovados");
      expect(text).toContain("Nenhuma leitura concluída ainda.");
      expect(text).not.toContain("Podem ser aprovados");
    });

    describe("With contracts on their way", () => {
      beforeAll(async () => {
        const readingId = await seed.insertDoneReading({
          cities: [seed.CITY, BETA],
        });
        // The chats and the signatures were seen just now: older than a day, the bot would not count them
        const seenAt = new Date().toISOString();

        await seed.insertContracts(
          readingId,
          [
            [
              1,
              "Residencial Alfa",
              "QD 01 LT 01",
              "CORRETOR UM",
              "ATENDENTE ANA",
              "pending",
              "signed",
              { items: [] },
              CLEAR,
            ],
            [
              2,
              "Residencial Alfa",
              "QD 01 LT 02",
              "Corretor Dois",
              "Atendente Ana",
              "in_review",
              "missing_buyer",
              { items: [] },
              CLEAR,
            ],
            // The reviewer asked for the second address, which the audit no longer misses
            [
              3,
              "Residencial Alfa",
              "QD 01 LT 03",
              "Corretor Dois",
              "Atendente Ana",
              "pending",
              "signed",
              { items: [request("Endereço", "Falta o endereço secundário")] },
              CLEAR,
            ],
            [
              4,
              "Residencial Alfa",
              "QD 02 LT 01",
              "CORRETOR UM",
              "Atendente Ana",
              "pending",
              "signed",
              { items: [] },
              {
                verdict: "findings",
                findings: [
                  NO_SECOND_ADDRESS,
                  {
                    kind: "blank_field",
                    id: "mother_name",
                    label: "Nome da mãe",
                  },
                ],
              },
            ],
            [
              5,
              "Residencial Alfa",
              "QD 02 LT 02",
              null,
              null,
              "pending",
              "signed",
              {
                items: [
                  request("Dados Pessoais", "Certidão de casamento vencida"),
                ],
              },
              CLEAR,
            ],
            [
              6,
              "Residencial Alfa",
              "QD 02 LT 03",
              "Corretor Dois",
              "Atendente Ana",
              "in_review",
            ],
            [
              7,
              "Residencial Alfa",
              "QD 02 LT 04",
              "Corretor Dois",
              "Atendente Ana",
              "in_review",
            ],
            [
              11,
              "Residencial Alfa",
              "QD 08 LT 01",
              "Corretor Um",
              "Atendente Ana",
              "approved",
            ],
            [
              12,
              "Residencial Alfa",
              "QD 08 LT 02",
              "Corretor Um",
              "Atendente Ana",
              "approved",
            ],
          ],
          { seenAt },
        );
        // Sent before the others: the first one to look at
        await seed.insertContracts(
          readingId,
          [
            [
              8,
              "Residencial Alfa",
              "QD 09 LT 01",
              "Corretor Dois",
              "Atendente Bia",
              "pending",
              "signed",
              { items: [] },
              CLEAR,
            ],
          ],
          { seenAt, sentAt: "2026-11-20T13:00:00Z" },
        );
        await seed.insertContracts(
          readingId,
          [
            [
              21,
              "Jardim Beta",
              "QD 05 LT 01",
              "CORRETOR UM",
              "Atendente Bia",
              "pending",
              "signed",
              // The request and the finding are about the same thing: it counts once
              { items: [request("Endereço", "Falta o endereço secundário")] },
              { verdict: "findings", findings: [NO_SECOND_ADDRESS] },
            ],
          ],
          { seenAt, city: BETA },
        );

        // Two contracts the bot said could be approved, approved since: in one of them a reviewer asked
        // for something first
        await seed.insertReviews(11, [
          { verdict: "approve", at: "2026-12-02T06:00:00Z", rules: "4" },
        ]);
        await seed.insertReviews(12, [
          { verdict: "approve", at: "2026-12-02T06:00:00Z", rules: "4" },
          {
            verdict: "pendency",
            at: "2026-12-03T06:00:00Z",
            rules: "4",
            reasons: [{ kind: "request", subject: "civil_certificate" }],
          },
          { verdict: "approve", at: "2026-12-04T06:00:00Z", rules: "4" },
        ]);
        await database.query({
          text: `
            INSERT INTO review_feedback (review_id, user_id, agrees)
            SELECT contract_reviews.id, $1, contract_reviews.verdict = 'approve'
            FROM contract_reviews;
          `,
          values: [(await orchestrator.createAuthenticatedUser()).user.id],
        });

        // One contract checked today and one waiting, and the audit of yesterday in both cities
        await seed.insertBotReviews(4, [{ verdict: "pendency", reasons: [] }]);
        await seed.insertBotReviews(6, [{ status: "queued" }]);
        await database.query({
          text: `
            INSERT INTO audit_runs (status, cities, vision, created_at, started_at, finished_at)
            SELECT 'done', $1, $2, at, at, at
            FROM (SELECT now() - interval '1 day' AS at) AS yesterday;
          `,
          values: [
            JSON.stringify([
              { code: "10", audited_count: 5, failed_count: 0 },
              { code: "20", audited_count: 2, failed_count: 0 },
            ]),
            JSON.stringify({
              model: "claude-haiku-5-5",
              asked: 10,
              input_tokens: 1_000_000,
              output_tokens: 100_000,
            }),
          ],
        });
      });

      test("Shows the numbers of the bot", async () => {
        const html = await getPage("/bot");
        const text = textOf(html);

        expect(text).toContain(
          "Painel Conferir 1 na fila Parecer 2 podem aprovar Auditoria dos aprovados 0 com achados hoje",
        );
        expect(html).toMatch(
          /<a (?=[^>]*aria-current="page")[^>]*href="\/bot">Painel</,
        );
        // The same line as in the other tabs: when the contracts were read, then the nightly round; the
        // queue and the contracts checked today are in the tab and the card, not repeated in the line
        expect(text).toMatch(
          /Bot de conferência Posição de \d\d\/\d\d às \d\dh\d\d · rodada da madrugada desligada/,
        );
        expect(text).not.toContain("conferidos hoje");
        expect(text).toContain("Podem ser aprovados 2 de 9 em andamento");
        expect(text).toContain("Conferidos hoje 1 1 na fila");
        // The contract a reviewer asked something of and then approved counts once
        expect(text).toContain(
          "“Pode aprovar” errado 50,0% 1 de 2 já decididos",
        );
        expect(text).toContain("Concordam com o bot 75,0% 3 de 4 respostas");
        expect(text).toContain(
          "O worker nunca foi ligado: os contratos mandados esperam até ele ligar.",
        );
      });

      test("Shows the contracts to act on now, the ones sent first at the top", async () => {
        const html = await getPage("/bot");
        const text = textOf(html);

        expect(text).toContain(
          "Pode aprovar 2 QD 09 LT 01 Residencial Alfa Corretor Dois · atendente Atendente Bia QD 01 LT 01 Residencial Alfa Corretor Um · atendente Atendente Ana Abrir na lista",
        );
        expect(text).toContain(
          "Conferir de novo 1 QD 01 LT 03 Residencial Alfa Corretor Dois · endereço secundário Abrir na lista",
        );
        expect(text).toContain(
          "Só falta assinatura 1 QD 01 LT 02 Residencial Alfa Corretor Dois · falta o comprador Abrir na lista",
        );
        expect(html).toContain('href="/bot/parecer"');
        expect(html).toContain('href="/bot/parecer?parecer=recheck"');
        expect(text).not.toContain("Cliente Secreto");
        expect(text).not.toContain("Certidão de casamento vencida");
      });

      test("Shows whose the pendências are and what is missing, counting each thing once a contract", async () => {
        const text = textOf(await getPage("/bot"));

        expect(text).toContain(
          "Tem pendência, por corretor 3 Corretor Contratos O que mais falta Corretor Um 2 Endereço secundário, Nome da mãe Sem corretor 1 Certidão e estado civil Ver os 3",
        );
        expect(text).toContain(
          "O que mais falta contratos Endereço secundário 2 Certidão e estado civil 1 Nome da mãe 1",
        );
        expect(text).toContain(
          "Parecer por empreendimento Residencial Alfa 2 1 1 2 2 8 Jardim Beta 1 1",
        );
      });

      test("Shows what the bot cannot tell, what can be sent to it and what it checked each day", async () => {
        const text = textOf(await getPage("/bot"));

        // One of the two already waits for the bot
        expect(text).toContain(
          "Não sei 2 Cadastro ainda não auditado 2 Chat ainda não lido 2 Conferir 1 agora",
        );
        expect(text).toContain(
          "Fila do bot 0 conferindo · 1 na fila QD 02 LT 03 Na fila Abrir a fila",
        );
        expect(text).toContain(
          `Contratos conferidos por dia 0 ${dayBefore(6)} 0 ${dayBefore(5)} 0 ${dayBefore(4)} 0 ${dayBefore(3)} 0 ${dayBefore(2)} 7 ${dayBefore(1)} 1 ${dayBefore(0)}`,
        );
      });

      test("Shows one city, which goes along to the other tabs, and says what is of all of them", async () => {
        const html = await getPage("/bot?cidade=Cidade+Beta");
        const text = textOf(html);

        expect(text).toContain("Podem ser aprovados 0 de 1 em andamento");
        expect(text).toContain(
          "Conferidos hoje 1 1 na fila · todas as cidades",
        );
        expect(text).toContain("“Pode aprovar” errado – nenhum decidido ainda");
        expect(text).toContain("Concordam com o bot – nenhuma resposta ainda");
        expect(text).toContain("Pode aprovar 0 Nenhum contrato.");
        expect(text).toContain("Contratos conferidos por dia todas as cidades");
        expect(text).not.toContain("QD 01 LT 01");
        expect(html).toContain('aria-label="Cidade: Cidade Beta"');
        expect(html).toContain('href="/bot/conferir?cidade=Cidade+Beta"');
        expect(html).toContain(
          'href="/bot/parecer?cidade=Cidade+Beta&amp;parecer=pendency"',
        );
      });

      test("Shows an administrator of one city only that city", async () => {
        const { cookie } = await orchestrator.createAuthenticatedUser({
          features: authorization.features.privileged,
          cities: [BETA.code],
        });

        const text = textOf(await getPage("/bot", { headers: { cookie } }));

        expect(text).toContain("Podem ser aprovados 0 de 1 em andamento");
        expect(text).toContain("Conferidos hoje 0 0 na fila");
        expect(text).toContain("Concordam com o bot – nenhuma resposta ainda");
        expect(text).toContain(`2 ${dayBefore(1)} 0 ${dayBefore(0)}`);
        expect(text).toContain("Nenhum contrato esperando.");
        expect(text).not.toContain("Residencial Alfa");
      });

      test("Warns that the worker was stopped by the panic button, until it goes on again", async () => {
        const warning =
          "O worker está parado pelo botão de pânico: um contrato mandado agora termina com falha.";
        const press = async (method) =>
          fetch(
            `${orchestrator.origin}/api/v1/worker-pause`,
            await orchestrator.asAdministrator({ method }),
          );

        await press("POST");
        expect(textOf(await getPage("/bot"))).toContain(warning);
        expect(textOf(await getPage("/bot/conferir"))).toContain(warning);

        await press("DELETE");
        expect(textOf(await getPage("/bot"))).not.toContain(warning);
      });

      test("Is linked from the bar on top, for administrators only", async () => {
        const home = await getPage("/");

        // One link for the bot: the other pages are tabs of it
        expect(home).toContain('href="/bot"');
        expect(home).not.toContain('href="/bot/parecer"');
        expect(home).not.toContain('href="/bot/auditoria"');
        expect(
          await getPage("/", await orchestrator.asOperator()),
        ).not.toContain('href="/bot"');
      });
    });
  });

  describe("Administrator who sees no city", () => {
    test("Is told to ask for the cities", async () => {
      const { cookie } = await orchestrator.createAuthenticatedUser({
        features: authorization.features.privileged,
        cities: [],
      });

      const text = textOf(await getPage("/bot", { headers: { cookie } }));

      expect(text).toContain("Sua conta ainda não vê nenhuma cidade.");
      expect(text).not.toContain("Residencial Alfa");
    });
  });
});
