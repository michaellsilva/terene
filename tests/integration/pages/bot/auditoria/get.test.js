import database from "#infra/database.js";
import authorization from "#models/authorization.js";
import orchestrator from "#tests/orchestrator.js";
import seed from "#tests/seed.js";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

const READ_AT = "2026-12-01T17:00:00Z";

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

describe("GET /bot/auditoria", () => {
  describe("Anonymous user", () => {
    test("Goes to the login, and back here after it", async () => {
      const response = await fetch(
        `${orchestrator.origin}/bot/auditoria?resultado=clear`,
        { redirect: "manual" },
      );

      expect(response.status).toBe(307);
      expect(response.headers.get("location")).toBe(
        "/login?next=%2Fbot%2Fauditoria%3Fresultado%3Dclear",
      );
    });

    test("The old address goes to the tab, with its filters", async () => {
      const response = await fetch(
        `${orchestrator.origin}/auditoria?resultado=clear`,
        { redirect: "manual" },
      );

      expect(response.status).toBe(307);
      expect(response.headers.get("location")).toBe(
        "/bot/auditoria?resultado=clear",
      );
    });
  });

  describe("User who may search but is not an administrator", () => {
    test("Sees that the account may not open the screen", async () => {
      const html = await getPage(
        "/bot/auditoria",
        await orchestrator.asOperator(),
      );

      expect(html).toContain(
        "Sua conta não tem permissão para ver esta tela. Peça a um administrador.",
      );
      expect(html).not.toContain("Auditar aprovados do dia");
    });
  });

  describe("Administrator", () => {
    test("With no finished reading", async () => {
      const text = textOf(await getPage("/bot/auditoria"));

      expect(text).toContain("Bot de conferência");
      expect(text).toContain("Conferir Parecer Auditoria dos aprovados");
      expect(text).toContain("Nenhuma leitura concluída ainda.");
      expect(text).not.toContain("Auditar aprovados do dia");
    });

    describe("With audited contracts", () => {
      beforeAll(async () => {
        const readingId = await seed.insertDoneReading({
          at: "2026-12-04T18:00:00Z",
        });
        await seed.insertContracts(readingId, [
          [
            1,
            "Residencial Alfa",
            "QD 01 LT 02",
            "Corretor Um",
            "Atendente Ana",
            "approved",
            null,
            null,
            {
              verdict: "findings",
              at: READ_AT,
              findings: [
                {
                  kind: "blank_field",
                  id: "mother_name",
                  label: "Nome da mãe",
                },
                {
                  kind: "second_address",
                  state: "partial",
                  lacks: ["Bairro", "CEP"],
                },
                { kind: "reference_contacts", count: 1, minimum: 2 },
                {
                  kind: "missing_attachment",
                  id: "birth_certificate",
                  label: "Certidão de nascimento",
                  certain: true,
                },
                {
                  kind: "missing_attachment",
                  id: "identity",
                  label: "Documento de identidade",
                  certain: false,
                },
                {
                  kind: "different_field",
                  id: "name",
                  label: "Nome",
                  of: "representative",
                  certain: false,
                },
              ],
            },
          ],
          [
            2,
            "Residencial Alfa",
            "QD 01 LT 01",
            "Corretor Um",
            "Atendente Ana",
            "approved",
            null,
            null,
            {
              verdict: "clear",
              facts: {
                person: "found",
                compared: [
                  { id: "name", label: "Nome", state: "matches" },
                  { id: "birth_date", label: "Nascimento", state: "matches" },
                  { id: "identity_number", label: "RG", state: "unread" },
                ],
                misfiled: [{ filed_as: "identity", holds: ["address_proof"] }],
              },
              at: READ_AT,
            },
          ],
          [
            3,
            "Residencial Alfa",
            "QD 02 LT 01",
            "Corretor Dois",
            "Atendente Bia",
            "approved",
            null,
            null,
            {
              verdict: "unknown",
              facts: { person: "not_found" },
              at: READ_AT,
            },
          ],
          [
            4,
            "Residencial Alfa",
            "QD 02 LT 02",
            "Corretor Dois",
            null,
            "approved",
          ],
          [
            5,
            "Residencial Alfa",
            "QD 03 LT 01",
            "Corretor Dois",
            "Atendente Bia",
            "pending",
            null,
            // The reviewer asks for the spouse and for the second address
            {
              items: [
                {
                  kind: "request",
                  field: "Dados Pessoais › Estado Civil",
                  description: "Cadastrar o cônjuge",
                  status: "open",
                  from: "reviewer",
                  at: "2026-12-01T15:00:00.000Z",
                },
                {
                  kind: "request",
                  field: "Endereço › CEP",
                  description: "Inserir endereço secundário",
                  status: "open",
                  from: "reviewer",
                  at: "2026-12-01T15:00:00.000Z",
                },
              ],
            },
            {
              verdict: "findings",
              at: READ_AT,
              findings: [{ kind: "spouse_missing" }],
            },
          ],
        ]);
        // The later run, of the contracts on their way alone, says nothing about the approved ones
        await database.query(`
          INSERT INTO audit_runs (
            status, scope, target_count, waiting_count, audited_count, created_at, started_at, finished_at
          )
          VALUES
            ('done', NULL, 4, 0, 4, '2026-12-05T06:00:00Z', '2026-12-05T06:00:00Z', '2026-12-05T06:10:00Z'),
            ('done', 'open', 1, 0, 1, '2026-12-05T07:00:00Z', '2026-12-05T07:00:00Z', '2026-12-05T07:10:00Z');
        `);
      });

      test("Shows the approved contracts with findings, what is missing and who reviewed them", async () => {
        const html = await getPage("/bot/auditoria?periodo=all");
        const text = textOf(html);

        // The tabs of the bot's page, this one open
        expect(text).toContain(
          "Conferir 0 na fila Parecer 0 podem aprovar Auditoria dos aprovados 0 com achados hoje",
        );
        expect(html).toMatch(
          /<a (?=[^>]*aria-current="page")[^>]*href="\/bot\/auditoria">Auditoria dos aprovados</,
        );
        // Only the approved ones: no group to choose
        expect(text).not.toContain("Em andamento");
        expect(text).toContain(
          "Todas as cidades · 1 de 4 aprovados com achados · auditoria de 05/12 às 03h10",
        );
        expect(text).toContain("Auditar aprovados do dia");
        // The cards, each a link that filters the list; the one chosen is filled with the orange of the
        // findings made darker, so its white text keeps a contrast of 4.5:1
        expect(html).toContain('<nav aria-label="Resultado">');
        expect(html).toMatch(
          /<a (?=[^>]*aria-current="page")(?=[^>]*background-color:#a56610)[^>]*href="\/bot\/auditoria\?periodo=all"[^>]*>/,
        );
        expect(html).toContain(
          'href="/bot/auditoria?periodo=all&amp;resultado=clear"',
        );
        // The period, next to the ones approved today
        expect(text).toContain("Aprovados Hoje 0 Todos 4");
        expect(text).toContain("Todos 4 aprovados");
        expect(text).toContain("Com achados 1 33,3% dos 3 auditados");
        expect(text).toContain("Sem achados 1 33,3% dos 3 auditados");
        expect(text).toContain("Ainda não auditado 1 de 4 contratos");
        // What is missing, without the document that may be under another type
        expect(text).toContain(
          "Falta anexar: certidão de nascimento Documento não anexado 1",
        );
        expect(text).toContain("Nome da mãe em branco Cadastro incompleto 1");
        // Counted by the finding alone, whatever each address lacks
        expect(text).toContain(
          "Endereço secundário incompleto Cadastro incompleto 1",
        );
        expect(text).not.toContain(
          "Conferir nos anexos: documento de identidade Documento",
        );
        // By attendant, without who has no audited contract yet
        expect(text).toContain(
          "Parte com achados Atendente Ana 1 2 50,0% Atendente Bia 0 1 0,0% Com achados 1 contrato",
        );
        // The contract and its findings, by development, with the search next to the city
        expect(html).toContain('aria-label="Buscar na lista"');
        expect(text).toContain(
          "Com achados 1 contrato Código Identificador Corretor Atendente Auditoria Residencial Alfa 1 contrato",
        );
        expect(text).toContain(
          "QD 01 LT 02 Corretor Um Atendente Ana Nome da mãe em branco Endereço secundário incompleto: falta bairro e CEP 1 contato de referência (mínimo 2) Falta anexar: certidão de nascimento Conferir nos anexos: documento de identidade Parece diferente no documento: nome do representante Cadastro lido em 01/12 às 14h00",
        );
        expect(text).not.toContain("QD 01 LT 01");
        // No approved contract here has its chat read: nothing to set next to the reviewers
        expect(text).not.toContain("Auditoria e conferentes");
        expect(html).not.toContain("Cliente Secreto");
      });

      test("Shows what the reading of the documents told besides the findings", async () => {
        const text = textOf(
          await getPage("/bot/auditoria?periodo=all&resultado=clear"),
        );

        expect(text).toContain(
          "QD 01 LT 01 Corretor Um Atendente Ana Sem achados Confere com os documentos: nome e nascimento Não deu para ler nos documentos: RG Anexo com o tipo trocado: comprovante de endereço, guardado como documento de identidade Cadastro lido em 01/12 às 14h00",
        );
      });

      test("Shows why the audit could not tell", async () => {
        const text = textOf(
          await getPage("/bot/auditoria?periodo=all&resultado=unknown"),
        );

        expect(text).toContain(
          "QD 02 LT 01 Corretor Dois Atendente Bia Cliente não encontrado no cadastro pelo nome do contrato",
        );
      });

      test("Leaves out the contracts still on their way, which are in the Parecer tab", async () => {
        // The group of the old address is no longer a filter
        const text = textOf(
          await getPage("/bot/auditoria?periodo=all&grupo=open&resultado=all"),
        );

        expect(text).toContain("1 de 4 aprovados com achados");
        expect(text).not.toContain("QD 03 LT 01");
        expect(text).not.toContain("Cônjuge não vinculado ao cadastro");
      });

      test("Goes back to the page without filters when a filter does not exist", async () => {
        const response = await fetch(
          `${orchestrator.origin}/bot/auditoria?resultado=talvez`,
          await orchestrator.asAdministrator({ redirect: "manual" }),
        );

        expect(response.status).toBe(307);
        expect(response.headers.get("location")).toBe("/bot/auditoria");
      });

      test("Says when the last run stopped before the end", async () => {
        await database.query({
          text: "INSERT INTO audit_runs (status, error, created_at, finished_at) VALUES ('failed', $1, now(), now());",
          values: [
            JSON.stringify({
              name: "SourceError",
              message: "O sistema de origem recusou o login do robô.",
              action: "Confira SOURCE_LOGIN e SOURCE_PASSWORD no .env.local.",
            }),
          ],
        });

        const text = textOf(await getPage("/bot/auditoria"));

        expect(text).toContain(
          "A última auditoria parou antes do fim. O sistema de origem recusou o login do robô. Confira SOURCE_LOGIN e SOURCE_PASSWORD no .env.local.",
        );
        // The time is still the one of the last run that finished
        expect(text).toContain("auditoria de 05/12 às 03h10");
      });

      test("Opens on the contracts approved today, and says when there are none", async () => {
        const text = textOf(await getPage("/bot/auditoria"));

        expect(text).toContain(
          "Todas as cidades · 0 de 0 aprovados hoje já auditados · auditoria de 05/12 às 03h10",
        );
        expect(text).toContain("Auditar aprovados do dia");
        expect(text).toContain(
          "Nenhum contrato aprovado hoje. Em Contratos, o botão Atualizar fila traz as aprovações mais novas.",
        );
        expect(text).not.toContain("QD 01 LT 02");
      });

      test("Shows the contracts approved today, and tells a registration read before the approval", async () => {
        await database.query(
          "UPDATE contracts SET status_since = now() WHERE source_code IN (1, 2, 4);",
        );
        await database.query(`
          UPDATE contract_audits SET audited_at = now() + interval '1 second'
          FROM contracts
          WHERE contracts.id = contract_audits.contract_id AND contracts.source_code = 2;
        `);

        const html = await getPage("/bot/auditoria?resultado=all");
        const text = textOf(html);

        expect(text).toContain("Auditoria dos aprovados 1 com achados hoje");
        expect(text).toContain("1 de 3 aprovados hoje já auditados");
        expect(text).toContain("Aprovados Hoje 3 Todos 4");
        expect(text).toContain("Todos 3 aprovados hoje");
        expect(text).toContain(
          "Cadastro lido em 01/12 às 14h00, antes da aprovação",
        );
        expect(text).toMatch(
          /QD 01 LT 01 Corretor Um Atendente Ana Sem achados Confere com os documentos: .* documento de identidade Cadastro lido em \d\d\/\d\d às \d\dh\d\d 1 QD 01 LT 02/,
        );
        expect(text).not.toContain("QD 02 LT 01");
        expect(html).toContain(
          'href="/bot/auditoria?periodo=all&amp;resultado=all"',
        );
      });

      test("Says how many contracts of the day the last audit left, while it is still the day", async () => {
        await database.query("DELETE FROM audit_runs WHERE status = 'failed';");
        await database.query(`
          INSERT INTO audit_runs (
            status, scope, target_count, waiting_count, audited_count, created_at, started_at, finished_at
          )
          VALUES ('done', 'approved', 80, 12, 80, now(), now(), now());
        `);
        const left =
          "A última auditoria leu 80 e deixou 12 contratos para depois, pelo limite de consultas ao sistema de origem.";

        expect(textOf(await getPage("/bot/auditoria"))).toContain(left);

        await database.query(
          "UPDATE audit_runs SET created_at = created_at - interval '1 day' WHERE target_count = 80;",
        );

        expect(textOf(await getPage("/bot/auditoria"))).not.toContain(left);
      });

      // Last, since it moves a contract to the approved ones
      test("Sets the audit next to what the reviewers ask for in the chat of the approved ones", async () => {
        await database.query(
          "UPDATE contracts SET status = 'approved_with_pending' WHERE source_code = 5;",
        );

        const text = textOf(
          await getPage("/bot/auditoria?periodo=all&resultado=all"),
        );

        expect(text).toContain(
          "QD 03 LT 01 Corretor Dois Atendente Bia Cônjuge não vinculado ao cadastro",
        );
        expect(text).toContain(
          "Auditoria e conferentes Assunto Conferentes pedem Auditoria também aponta Só lendo o documento Só a auditoria aponta Endereço secundário 1 0 0 0 Cônjuge 1 1 0 0",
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

      const html = await getPage("/bot/auditoria", { headers: { cookie } });

      expect(html).toContain("Sua conta ainda não vê nenhuma cidade.");
      expect(html).not.toContain("Auditar aprovados do dia");
      expect(html).not.toContain("Residencial Alfa");
    });
  });
});
