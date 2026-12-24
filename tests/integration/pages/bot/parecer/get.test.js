import database from "#infra/database.js";
import authorization from "#models/authorization.js";
import orchestrator from "#tests/orchestrator.js";
import seed from "#tests/seed.js";

const CLEAR = { verdict: "clear" };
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

describe("GET /bot/parecer", () => {
  describe("Anonymous user", () => {
    test("Goes to the login, and back here after it", async () => {
      const response = await fetch(
        `${orchestrator.origin}/bot/parecer?parecer=pendency`,
        { redirect: "manual" },
      );

      expect(response.status).toBe(307);
      expect(response.headers.get("location")).toBe(
        "/login?next=%2Fbot%2Fparecer%3Fparecer%3Dpendency",
      );
    });

    test("The old address goes to the tab, with its filters", async () => {
      const response = await fetch(
        `${orchestrator.origin}/parecer?parecer=pendency`,
        { redirect: "manual" },
      );

      expect(response.status).toBe(307);
      expect(response.headers.get("location")).toBe(
        "/bot/parecer?parecer=pendency",
      );
    });
  });

  describe("User who may search but is not an administrator", () => {
    test("Sees that the account may not open the screen", async () => {
      const html = await getPage(
        "/bot/parecer",
        await orchestrator.asOperator(),
      );

      expect(html).toContain(
        "Sua conta não tem permissão para ver esta tela. Peça a um administrador.",
      );
      expect(html).not.toContain("Pode aprovar");
    });
  });

  describe("Administrator", () => {
    test("With no finished reading", async () => {
      const text = textOf(await getPage("/bot/parecer"));

      expect(text).toContain("Bot de conferência");
      expect(text).toContain("Conferir Parecer Auditoria dos aprovados");
      expect(text).toContain("Nenhuma leitura concluída ainda.");
      expect(text).not.toContain("Pode aprovar");
    });

    describe("With contracts on their way", () => {
      beforeAll(async () => {
        const readingId = await seed.insertDoneReading({
          at: "2026-12-04T18:00:00Z",
        });
        await seed.insertContracts(
          readingId,
          [
            [
              1,
              "Residencial Alfa",
              "QD 01 LT 02",
              "Corretor Um",
              "Atendente Ana",
              "pending",
              "signed",
              { items: [] },
              CLEAR,
            ],
            [
              2,
              "Residencial Alfa",
              "QD 01 LT 01",
              "Corretor Um",
              "Atendente Ana",
              "pending",
              "missing_buyer",
              { items: [] },
              CLEAR,
            ],
            // The reviewer asked for the second address, the audit no longer misses it, and the broker
            // wrote last
            [
              3,
              "Residencial Alfa",
              "QD 02 LT 01",
              "Corretor Dois",
              "Atendente Bia",
              "pending",
              "signed",
              {
                items: [
                  request("Endereço › CEP", "Falta o endereço secundário"),
                ],
                last_message: {
                  from: "broker",
                  at: "2026-12-02T12:00:00.000Z",
                },
              },
              CLEAR,
            ],
            [
              4,
              "Residencial Alfa",
              "QD 02 LT 02",
              "Corretor Dois",
              "Atendente Bia",
              "pending",
              "not_sent",
              {
                items: [
                  request(
                    "Dados Pessoais › Nome",
                    "RG ilegível, anexar de novo",
                  ),
                ],
              },
              {
                verdict: "findings",
                findings: [
                  { kind: "reference_contacts", count: 1, minimum: 2 },
                  {
                    kind: "missing_attachment",
                    id: "birth_certificate",
                    label: "Certidão de nascimento",
                    kinds: ["birth_certificate"],
                    certain: false,
                  },
                ],
              },
            ],
            [
              5,
              "Residencial Alfa",
              "QD 03 LT 01",
              "Corretor Um",
              null,
              "awaiting",
            ],
            // The reviewer found the identity document unreadable, and a file was sent after that
            [
              7,
              "Residencial Alfa",
              "QD 04 LT 01",
              "Corretor Dois",
              "Atendente Bia",
              "pending",
              "signed",
              {
                items: [
                  request(
                    "Dados Pessoais › Nome",
                    "RG ilegível, anexar de novo",
                  ),
                ],
              },
              {
                verdict: "clear",
                facts: {
                  person: "found",
                  sent_since: {
                    at: "2026-12-01T15:00:00.000Z",
                    files: 1,
                    undated: 0,
                  },
                },
              },
            ],
            // Approved after the bot had said it could be
            [
              6,
              "Residencial Alfa",
              "QD 03 LT 02",
              "Corretor Um",
              null,
              "approved",
            ],
          ],
          // The chats and the signatures were seen in the night before the reading
          { seenAt: "2026-12-04T06:10:00Z" },
        );
      });

      test("Shows the contracts that can be approved and the count of each opinion", async () => {
        const html = await getPage("/bot/parecer");
        const text = textOf(html);

        // The tabs of the bot's page, this one open
        expect(text).toContain(
          "Conferir 0 na fila Parecer 1 pode aprovar Auditoria dos aprovados 0 com achados hoje",
        );
        expect(html).toMatch(
          /<a (?=[^>]*aria-current="page")[^>]*href="\/bot\/parecer">Parecer</,
        );
        expect(text).toContain(
          "Bot de conferência Posição de 04/12 às 15h00 · rodada da madrugada desligada",
        );
        expect(text).toContain(
          "Todas as cidades · 1 de 6 em andamento pode ser aprovado Pode aprovar 1",
        );
        // The search next to the city and the development, and the contracts by development
        expect(html).toContain('aria-label="Buscar na lista"');
        expect(text).toContain(
          "Pode aprovar 1 contrato Código Identificador Corretor Atendente Status Parecer Residencial Alfa 1 contrato",
        );
        // The cards, each a link that filters the list, the one chosen filled with a darker shade where
        // white would not read on the opinion's color
        expect(html).toContain('<nav aria-label="Parecer">');
        expect(html).toMatch(
          /<a (?=[^>]*aria-current="page")(?=[^>]*background-color:#0b4a38)[^>]*href="\/bot\/parecer"[^>]*>/,
        );
        expect(html).toContain('href="/bot/parecer?parecer=signature"');
        expect(html).toContain('href="/bot/parecer?parecer=all"');
        expect(text).toContain("Todos 6 em andamento");
        expect(text).toContain("Pode aprovar 1 16,7% dos 6 em andamento");
        expect(text).toContain(
          "Só falta assinatura 1 16,7% dos 6 em andamento",
        );
        expect(text).toContain("Conferir de novo 2 33,3% dos 6 em andamento");
        expect(text).toContain("Tem pendência 1 16,7% dos 6 em andamento");
        expect(text).toContain("Não sei 1 16,7% dos 6 em andamento");
        // The list
        expect(text).toContain("Pode aprovar 1 contrato");
        // With when the registration was read, on the screen and not in a tooltip
        expect(text).toMatch(
          /QD 01 LT 02 Corretor Um Atendente Ana Com pendência Pode aprovar Cadastro lido em \d\d\/\d\d às \d\dh\d\d/,
        );
        expect(text).not.toContain("QD 01 LT 01");
        // Nothing was kept of what the bot said before: nothing to set next to the reviewers
        expect(text).not.toContain("Parecer e conferentes");
        expect(html).not.toContain("Cliente Secreto");
      });

      test("Shows the reasons of each opinion", async () => {
        const text = textOf(await getPage("/bot/parecer?parecer=all"));

        expect(text).toContain(
          "QD 01 LT 01 Corretor Um Atendente Ana Com pendência Só falta assinatura Assinatura: falta o comprador",
        );
        expect(text).toMatch(
          /QD 02 LT 01 Corretor Dois Atendente Bia Com pendência Conferir de novo Pedido que parece atendido: endereço secundário Cadastro lido em \d\d\/\d\d às \d\dh\d\d Corretor respondeu em 02\/12 às 09h00/,
        );
        expect(text).toContain(
          "QD 02 LT 02 Corretor Dois Atendente Bia Com pendência Tem pendência 1 contato de referência (mínimo 2) Pedido aberto no chat: documento de identidade Conferir nos anexos: certidão de nascimento Não enviado para assinatura",
        );
        expect(text).toContain(
          "QD 03 LT 01 Corretor Um – Aguardando conferência Não sei Cadastro ainda não auditado Chat ainda não lido Assinatura ainda não verificada",
        );
        expect(text).toContain(
          "QD 04 LT 01 Corretor Dois Atendente Bia Com pendência Conferir de novo Anexo novo depois do pedido: documento de identidade",
        );
        // The words of the request stay in the chat
        expect(text).not.toContain("ilegível");
      });

      test("Says to check again a contract whose registration was read days ago", async () => {
        const setReadAt = (moment) =>
          database.query({
            text: `
              UPDATE contract_audits SET audited_at = $1
              FROM contracts
              WHERE contracts.id = contract_audits.contract_id AND contracts.source_code = 1;
            `,
            values: [moment],
          });
        await setReadAt("2026-12-01T17:00:00Z");

        const text = textOf(await getPage("/bot/parecer?parecer=recheck"));
        await setReadAt(new Date().toISOString());

        expect(text).toContain("0 de 6 em andamento podem ser aprovados");
        expect(text).toContain(
          "QD 01 LT 02 Corretor Um Atendente Ana Com pendência Conferir de novo Cadastro lido há mais de 2 dias Cadastro lido em 01/12 às 14h00",
        );
      });

      test("Sets the bot next to what the reviewers did afterwards", async () => {
        await seed.insertReviews(6, [
          { verdict: "approve", at: "2026-12-03T06:30:00Z" },
        ]);
        await seed.insertReviews(4, [
          { verdict: "signature", at: "2026-12-02T06:30:00Z" },
          {
            verdict: "pendency",
            at: "2026-12-03T06:30:00Z",
            reasons: [{ kind: "request", subject: "identity_document" }],
          },
        ]);

        const text = textOf(await getPage("/bot/parecer"));

        expect(text).toContain(
          "Parecer e conferentes Parecer do bot Aprovados depois Com pendência depois Pode aprovar 1 0 Só falta assinatura 0 1 Conferir de novo 0 0 Tem pendência 0 – Não sei 0 0",
        );
      });

      test("Goes back to the page without filters when a filter does not exist", async () => {
        const response = await fetch(
          `${orchestrator.origin}/bot/parecer?parecer=talvez`,
          await orchestrator.asAdministrator({ redirect: "manual" }),
        );

        expect(response.status).toBe(307);
        expect(response.headers.get("location")).toBe("/bot/parecer");
      });

      test("Keeps the development chosen in the links of the other tabs", async () => {
        const html = await getPage(
          "/bot/parecer?empreendimento=Residencial+Alfa",
        );

        expect(html).toContain('href="/bot?empreendimento=Residencial+Alfa"');
        expect(html).toContain(
          'href="/bot/auditoria?empreendimento=Residencial+Alfa"',
        );
      });
    });
  });

  describe("Administrator who sees no city", () => {
    test("Is told to ask for the cities", async () => {
      const { cookie } = await orchestrator.createAuthenticatedUser({
        features: authorization.features.privileged,
        cities: [],
      });

      const html = await getPage("/bot/parecer", { headers: { cookie } });

      expect(html).toContain("Sua conta ainda não vê nenhuma cidade.");
      expect(html).not.toContain("Residencial Alfa");
    });
  });
});
