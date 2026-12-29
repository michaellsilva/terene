import database from "#infra/database.js";
import orchestrator from "#tests/orchestrator.js";
import seed from "#tests/seed.js";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

async function getPage(path, options) {
  const response = await fetch(
    `${orchestrator.origin}${path}`,
    options ?? (await orchestrator.asWritingAdministrator()),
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

describe("GET /bot/atendimento", () => {
  describe("Anonymous user", () => {
    test("Goes to the login, and back here after it", async () => {
      const response = await fetch(`${orchestrator.origin}/bot/atendimento`, {
        redirect: "manual",
      });

      expect(response.status).toBe(307);
      expect(response.headers.get("location")).toBe(
        "/login?next=%2Fbot%2Fatendimento",
      );
    });
  });

  describe("User who may search but is not an administrator", () => {
    test("Sees that the account may not open the screen", async () => {
      const html = await getPage(
        "/bot/atendimento",
        await orchestrator.asOperator(),
      );

      expect(html).toContain(
        "Sua conta não tem permissão para ver esta tela. Peça a um administrador.",
      );
    });
  });

  describe("Administrator", () => {
    test("With no finished reading", async () => {
      const text = textOf(await getPage("/bot/atendimento"));

      expect(text).toContain("Bot de conferência");
      expect(text).toContain("Atendimento");
      expect(text).toContain("Nenhuma leitura concluída ainda.");
    });

    describe("With contracts awaiting review", () => {
      beforeAll(async () => {
        const readingId = await seed.insertDoneReading();
        await seed.insertContracts(readingId, [
          [
            1,
            "Residencial Alfa",
            "QD 01 LT 01",
            "Corretor Um",
            "Atendente Ana",
            "awaiting",
          ],
          [
            2,
            "Residencial Alfa",
            "QD 01 LT 02",
            "Corretor Dois",
            "Atendente Ana",
            "awaiting",
          ],
          [
            3,
            "Residencial Alfa",
            "QD 01 LT 03",
            "Corretor Três",
            "Robô de Testes",
            "in_review",
            "not_sent",
          ],
        ]);
      });

      beforeEach(async () => {
        await database.query("TRUNCATE bot_attendances, bot_attendance_steps;");
      });

      test("Lists them, each with the button that hands it to the bot", async () => {
        const text = textOf(await getPage("/bot/atendimento"));

        expect(text).toContain("Aguardando conferência 2 contratos");
        expect(text).toContain("QD 01 LT 01");
        expect(text).toContain("QD 01 LT 02");
        expect(text).not.toContain("QD 01 LT 03");
        expect(text.match(/Deixar com o bot/g)).toHaveLength(2);
      });

      test("Without the buttons for an administrator who may not change contracts", async () => {
        const text = textOf(
          await getPage(
            "/bot/atendimento",
            await orchestrator.asAdministrator(),
          ),
        );

        expect(text).toContain("QD 01 LT 01");
        expect(text).not.toContain("Deixar com o bot");
        expect(text).toContain(
          "Só quem pode mudar contratos no sistema de origem deixa um contrato com o bot.",
        );
      });

      test("Shows the contract the bot has, step by step, with the message waiting for the go-ahead", async () => {
        await seed.insertBotAttendance(3, {
          verdict: "signature",
          reasons: [{ kind: "signature", state: "not_sent" }],
          steps: [
            {
              kind: "take",
              status: "done",
              result: { integrated: true, integrates: false },
            },
            { kind: "announce", status: "done", text: "Olá, comecei." },
            {
              kind: "review",
              status: "done",
              result: { verdict: "signature" },
            },
            { kind: "collect", status: "waiting" },
          ],
        });

        const text = textOf(await getPage("/bot/atendimento"));

        expect(text).toContain("Com o bot: QD 01 LT 03");
        expect(text).toContain("Contrato 3");
        expect(text).toContain("Assumir o contrato");
        expect(text).toContain("O contrato já estava integrado com o ERP.");
        expect(text).toContain("Avisar no chat que a conferência começou");
        expect(text).toContain("Olá, comecei.");
        expect(text).toContain("Parecer: Só falta assinatura.");
        expect(text).toContain("Enviar para assinatura Esperando o seu ok");
        expect(text).toContain("Devolver para a fila");
        expect(text).toContain("Parar o bot");
        // One contract at a time: no button on the others meanwhile
        expect(text).not.toContain("Deixar com o bot");
        expect(text).toContain(
          "O bot confere um contrato de cada vez: decida o que ele espera, ou pare o atendimento, para deixar outro com ele.",
        );
        expect(text).toContain("1 esperando o seu ok");
        expect(text).toContain("1 espera o seu ok");
      });

      test("Shows the request for a correction with the way to say a person already made it", async () => {
        const review = {
          kind: "review",
          status: "done",
          result: { verdict: "pendency", fixes: ["preencher nome da mãe"] },
        };
        await seed.insertBotAttendance(3, {
          verdict: "pendency",
          steps: [
            { kind: "take", status: "done" },
            { kind: "announce", status: "done", text: "Olá, comecei." },
            review,
            { kind: "ask_fix", status: "skipped", result: { asked: true } },
            { kind: "wait_broker", status: "done", result: { answered: true } },
            {
              ...review,
              result: { verdict: "pendency", fixes: ["anexar certidão"] },
            },
            { kind: "ask_fix", status: "waiting", text: "Falta a certidão." },
          ],
        });

        const text = textOf(await getPage("/bot/atendimento"));

        expect(text).toContain(
          "Pedir a correção ao corretor Já pedido por uma pessoa",
        );
        expect(text).toContain(
          "Pedir a correção ao corretor Esperando o seu ok",
        );
        expect(text).toContain("Falta a certidão.");
        expect(text).toContain("Escrever no chat");
        expect(text).toContain("Já pedi");
        expect(text).toContain(
          "Com “Já pedi”, o bot não escreve e espera a resposta do corretor. Com “Pular”, ele para e espera você.",
        );
      });

      test("Shows which fields the bot would fill in or correct from the documents, and never what goes in them", async () => {
        const spouseMother = {
          id: "mother_name",
          label: "Nome da mãe",
          of: "spouse",
        };
        await seed.insertBotAttendance(3, {
          verdict: "pendency",
          steps: [
            { kind: "take", status: "done" },
            { kind: "announce", status: "done", text: "Olá, comecei." },
            {
              kind: "review",
              status: "done",
              result: {
                verdict: "pendency",
                fillable: [
                  { id: "identity_number", label: "RG", of: "spouse" },
                  spouseMother,
                  { id: "birth_date", label: "Nascimento", of: null },
                ].map((field) => ({ ...field, document: "identity" })),
              },
            },
            {
              kind: "fill",
              status: "done",
              result: {
                filled: [
                  { ...spouseMother, from: "identity" },
                  {
                    id: "birth_date",
                    label: "Nascimento",
                    of: null,
                    from: "identity",
                    corrects: true,
                  },
                ],
                left: [
                  {
                    id: "identity_issuer",
                    label: "Órgão expedidor",
                    of: null,
                    from: "identity",
                    corrects: true,
                  },
                ],
              },
            },
            {
              kind: "notify_filled",
              status: "done",
              text: "Preenchi o nome da mãe do cônjuge.",
            },
            {
              kind: "review",
              status: "done",
              result: {
                verdict: "pendency",
                fillable: [
                  {
                    id: "identity_number",
                    label: "RG",
                    of: "spouse",
                    document: "identity",
                  },
                  {
                    id: "mother_name",
                    label: "Nome da mãe",
                    of: null,
                    document: "identity",
                    corrects: true,
                  },
                ],
              },
            },
            { kind: "fill", status: "waiting" },
          ],
        });

        const text = textOf(await getPage("/bot/atendimento"));

        expect(text).toContain(
          "Corrigir o cadastro pelos documentos anexados Feito",
        );
        expect(text).toContain(
          "Preenchido (cônjuge: nome da mãe). Corrigido (cliente: nascimento). Os documentos mostram também o que não estava na lista (cliente: órgão expedidor): não foi gravado e volta na próxima conferência.",
        );
        expect(text).toContain(
          "Corrigir o cadastro pelos documentos anexados Esperando o seu ok",
        );
        expect(text).toContain(
          "Em branco no cadastro e escrito nos documentos anexados (cônjuge: RG). Preenchido no cadastro, mas diferente do documento anexado (cliente: nome da mãe): o bot troca pelo que o documento diz. O bot lê os documentos de novo na hora de gravar e grava só os campos acima; os valores não aparecem aqui. Com “Pular”, tudo é pedido ao corretor.",
        );
        expect(text).toContain("Avisar no chat o que foi corrigido");
      });

      test("Shows the contract the bot picked, to take it or leave it to the reviewers", async () => {
        await seed.insertBotAttendance(1, {
          scheduled: true,
          steps: [{ kind: "take", status: "waiting" }],
        });

        const text = textOf(await getPage("/bot/atendimento"));

        expect(text).toContain("O bot quer assumir: QD 01 LT 01");
        expect(text).toContain("É o contrato que espera há mais tempo.");
        expect(text).toContain("Deixar para os conferentes");
        expect(text).not.toContain("Parar o bot");
      });

      test("Shows the installment to bill before the go-ahead, and more than one contract at once", async () => {
        await seed.insertBotAttendance(3, {
          parked: true,
          steps: [
            { kind: "take", status: "done", result: { bills: true } },
            { kind: "approve", status: "done" },
            { kind: "notify_approved", status: "done", text: "Aprovado!" },
            {
              kind: "find_bill",
              status: "done",
              result: {
                integrated: true,
                installment: {
                  number: "1",
                  type: "CM",
                  amount: 1350.5,
                  due: "2027-01-10",
                  issued: false,
                },
              },
            },
            { kind: "bill", status: "waiting" },
          ],
        });
        await seed.insertBotAttendance(2, {
          parked: true,
          steps: [
            { kind: "take", status: "done" },
            { kind: "wait_broker", status: "running" },
          ],
        });

        const text = textOf(await getPage("/bot/atendimento")).replace(
          /\u00a0/g,
          " ",
        );

        expect(text).toContain("Com o bot: QD 01 LT 03");
        expect(text).toContain(
          "Parcela 1 (CM): R$ 1.350,50, vence em 10/01/2027.",
        );
        expect(text).toContain("Gerar o boleto da corretagem");
        expect(text).toContain("Encerrar");
        expect(text).toContain("Com o bot: QD 01 LT 02");
        expect(text).toContain("Esperar a resposta do corretor");
        expect(text).toContain("1 esperando o seu ok · 1 em andamento");
        // Both only wait for someone else or are approved: the bot may have another one
        expect(text).toContain("Deixar com o bot");
      });

      test("Lists the attendances that ended", async () => {
        await seed.insertBotAttendance(1, {
          status: "refused",
          error: {
            name: "RefusedError",
            message:
              "A escrita no sistema de origem está desligada neste worker. Nada foi mudado.",
          },
          steps: [{ kind: "take", status: "refused" }],
        });

        const text = textOf(await getPage("/bot/atendimento"));

        expect(text).toContain("Últimos atendimentos");
        expect(text).toContain("QD 01 LT 01 · Residencial Alfa");
        expect(text).toContain("Não assumido");
        expect(text).toContain(
          "A escrita no sistema de origem está desligada neste worker. Nada foi mudado.",
        );
      });
    });
  });
});
