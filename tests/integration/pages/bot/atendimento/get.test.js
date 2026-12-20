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
          "O bot atende um contrato de cada vez: termine ou pare o atendimento em andamento para deixar outro com ele.",
        );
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
