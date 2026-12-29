import authorization from "#models/authorization.js";
import actionSeed from "#tests/action-seed.js";
import orchestrator from "#tests/orchestrator.js";
import seed from "#tests/seed.js";

const BETA = { code: "20", name: "Cidade Beta" };
const DAY = "2026-12-10";
const FORBIDDEN =
  "Sua conta não tem permissão para ver esta tela. Peça a um administrador.";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();

  const readingId = await seed.insertDoneReading({ cities: [seed.CITY, BETA] });
  await seed.insertContracts(readingId, [
    [1, "Residencial Alfa", "QD 01 LT 01", "Corretor Um", null, "in_review"],
    [2, "Residencial Alfa", "QD 01 LT 02", "Corretor Um", null, "approved"],
    [3, "Residencial Gama", "QD 02 LT 01", "Corretor Dois", null, "awaiting"],
  ]);
  await seed.insertContracts(
    readingId,
    [[21, "Jardim Beta", "QD 05 LT 01", "Corretor Tres", null, "awaiting"]],
    { city: BETA },
  );

  const { user } = await orchestrator.createAuthenticatedUser({
    username: "quem.pediu",
  });
  const distributionId = await actionSeed.insertDistribution({
    cities: [seed.CITY.code, BETA.code],
    by: user.id,
    at: "2026-12-10T15:00:00Z",
  });

  await actionSeed.insertAction(3, {
    action: "assign",
    at: "2026-12-10T15:00:00Z",
    by: user.id,
    statusBefore: "awaiting",
    statusAfter: "in_review",
    assignee: { code: 501, name: "PAULA CONFERENTE" },
    distributionId,
  });
  await actionSeed.insertAction(21, {
    action: "assign",
    status: "refused",
    at: "2026-12-10T15:00:01Z",
    by: user.id,
    assignee: { code: 601, name: "BRUNO CONFERENTE" },
    error: {
      name: "RefusedError",
      message:
        "A escrita no sistema de origem está desligada neste worker. Nada foi mudado.",
      action: "Nada foi mudado no sistema de origem.",
    },
    distributionId,
  });
  // Written, and the reading after it did not see the change
  await actionSeed.insertAction(2, {
    action: "collect_signature",
    status: "failed",
    written: true,
    at: "2026-12-10T14:00:00Z",
    by: user.id,
    statusBefore: "approved",
    statusAfter: "approved",
    signatureBefore: "not_sent",
    signatureAfter: "not_sent",
    error: {
      name: "SourceError",
      message:
        "O sistema de origem respondeu que mandou, mas o pedido de assinatura não aparece.",
      action: "Confira o contrato no sistema de origem.",
    },
  });
  await actionSeed.insertBotStep(1, {
    kind: "announce",
    at: "2026-12-10T16:00:00Z",
    by: user.id,
    text: "Bom dia! Falta o RG da Maria Cliente.",
  });
});

async function getPage(query = "", options) {
  const response = await fetch(`${orchestrator.origin}/acoes${query}`, {
    redirect: "manual",
    ...(options ?? (await orchestrator.asAdministrator())),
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

// The rows of the table, each as the text a person reads
function rowsOf(html) {
  return html
    .split("<tbody>")[1]
    .split("</tbody>")[0]
    .split("<tr")
    .slice(1)
    .map(textOf);
}

describe("GET /acoes", () => {
  describe("Anonymous user", () => {
    test("Goes to the login, and back here after it", async () => {
      const response = await fetch(`${orchestrator.origin}/acoes`, {
        redirect: "manual",
      });

      expect(response.status).toBe(307);
      expect(response.headers.get("location")).toBe("/login?next=%2Facoes");
    });
  });

  describe("User who is not an administrator", () => {
    test("Sees that the account may not open the screen, and no link to it", async () => {
      const html = await getPage(
        `?dia=${DAY}`,
        await orchestrator.asOperator(),
      );

      expect(html).toContain(FORBIDDEN);
      expect(html).not.toContain("<table");
      expect(html).not.toContain('href="/acoes"');
      expect(html).not.toContain("QD 01 LT 02");
    });
  });

  describe("Administrator", () => {
    test("Sees the actions of the day, the ones to check first", async () => {
      const html = await getPage(`?dia=${DAY}`);
      const text = textOf(html);

      expect(html).toContain('href="/acoes"');
      expect(html).toMatch(/<title[^>]*>Ações · 10-12-2026<\/title>/);
      expect(text).toContain(
        "Todas as cidades · 10/12/2026 · 4 ações · 1 para conferir",
      );
      expect(html).toContain("Baixar PDF");
      expect(html).toMatch(/<input[^>]*type="date"[^>]*value="2026-12-10"/);

      const rows = rowsOf(html);

      expect(rows).toHaveLength(4);
      // Código before Identificador, as in the reports
      expect(textOf(html.split("<thead>")[1].split("</thead>")[0])).toMatch(
        /Hora Quem Origem Código Empreendimento Identificador Ação Antes e depois Resultado/,
      );
      // Written and not confirmed: on top, with what to do about it
      expect(rows[0]).toMatch(
        /11h00 quem\.pediu Menu 2 Residencial Alfa Cidade Alfa QD 01 LT 02 Enviar para assinatura Aprovado Assinatura: Não enviado para assinatura Não confirmada O sistema de origem respondeu que mandou, mas o pedido de assinatura não aparece\. Confira o contrato no sistema de origem\./,
      );
      expect(html).toMatch(/<tr class="[^"]*attention[^"]*">/);
      // Then the newest: the bot's message, with no word of it
      expect(rows[1]).toMatch(
        /13h00 quem\.pediu Bot 1 Residencial Alfa Cidade Alfa QD 01 LT 01 Avisar no chat que a conferência começou – Feita/,
      );
      // Refused with the writes off: nothing to check, so only why
      expect(rows[2]).toMatch(
        /12h00 quem\.pediu Distribuição 21 Jardim Beta Cidade Beta QD 05 LT 01 Direcionar atendimento para Bruno Conferente – Recusada A escrita no sistema de origem está desligada neste worker\. Nada foi mudado\./,
      );
      expect(rows[2]).not.toContain("Nada foi mudado no sistema de origem.");
      expect(rows[3]).toMatch(
        /12h00 quem\.pediu Distribuição 3 Residencial Gama Cidade Alfa QD 02 LT 01 Direcionar atendimento para Paula Conferente Aguardando conferência → Em conferência Feita/,
      );
    });

    test("Never shows the client nor the words written in the chat", async () => {
      const html = await getPage(`?dia=${DAY}`);

      expect(html).not.toContain("Cliente Secreto");
      expect(html).not.toContain("Maria Cliente");
      expect(html).not.toContain("vendedor.teste");
    });

    test("Filters by origin and by outcome, each chip with its count", async () => {
      const html = await getPage(`?dia=${DAY}&origem=distribution`);
      const text = textOf(html);

      expect(rowsOf(html)).toHaveLength(2);
      expect(text).toContain("Todas 4");
      expect(text).toContain("Distribuição 2");
      // The outcomes of the distribution only
      expect(text).toContain("Recusada 1");
      expect(text).toContain("Não confirmada 0");
      expect(html).toContain(
        'href="/acoes?dia=2026-12-10&amp;origem=distribution&amp;resultado=refused"',
      );
      expect(html).toMatch(
        /<a[^>]*aria-current="page"[^>]*href="\/acoes\?dia=2026-12-10&amp;origem=distribution"|<a[^>]*href="\/acoes\?dia=2026-12-10&amp;origem=distribution"[^>]*aria-current="page"/,
      );

      const refused = await getPage(
        `?dia=${DAY}&origem=distribution&resultado=refused`,
      );

      expect(rowsOf(refused)).toHaveLength(1);
      expect(rowsOf(refused)[0]).toContain("QD 05 LT 01");
    });

    test("In one city, leaves out the column the place already says", async () => {
      const html = await getPage(`?dia=${DAY}&cidade=Cidade Beta`);
      const text = textOf(html);

      expect(html).toMatch(
        /<title[^>]*>Ações · Cidade Beta · 10-12-2026<\/title>/,
      );
      expect(text).toContain("Cidade Beta · 10/12/2026 · 1 ação");
      expect(text).not.toContain("para conferir");
      expect(rowsOf(html)).toHaveLength(1);
      expect(html.split("<thead>")[1].split("</thead>")[0]).not.toContain(
        "Empreendimento",
      );
    });

    test("On a day without actions, says so", async () => {
      const html = await getPage("?dia=2026-11-30");

      expect(html).toContain("Nenhuma ação neste dia.");
      expect(html).not.toContain("<table");
      expect(html).not.toContain("Baixar PDF");
    });

    test("With filters that leave nothing, says so and keeps the filters", async () => {
      const html = await getPage(`?dia=${DAY}&origem=bot&resultado=refused`);

      expect(html).toContain("Nenhuma ação com estes filtros.");
      expect(textOf(html)).toContain("Bot 0");
    });

    test.each([
      ["a day that is not one", "?dia=ontem&cidade=Cidade Beta"],
      ["a filter that does not exist", "?origem=email&cidade=Cidade Beta"],
    ])("With %s, goes back to today in the same place", async (_, query) => {
      const response = await fetch(`${orchestrator.origin}/acoes${query}`, {
        redirect: "manual",
        ...(await orchestrator.asAdministrator()),
      });

      expect(response.status).toBe(307);
      expect(response.headers.get("location")).toBe(
        "/acoes?cidade=Cidade+Beta",
      );
    });
  });

  describe("Administrator limited to some cities", () => {
    test("Sees only the actions of its cities", async () => {
      const { cookie } = await orchestrator.createAuthenticatedUser({
        features: authorization.features.privileged,
        cities: ["20"],
      });

      const html = await getPage(`?dia=${DAY}`, { headers: { cookie } });

      expect(textOf(html)).toContain("Todas as cidades · 10/12/2026 · 1 ação");
      expect(rowsOf(html)).toHaveLength(1);
      expect(html).toContain("QD 05 LT 01");
      expect(html).not.toContain("QD 01 LT 02");
      expect(html).not.toContain("Residencial Alfa");
    });

    test("Seeing no city, is told to ask for one", async () => {
      const { cookie } = await orchestrator.createAuthenticatedUser({
        features: authorization.features.privileged,
        cities: [],
      });

      const html = await getPage(`?dia=${DAY}`, { headers: { cookie } });

      expect(html).toContain("Sua conta ainda não vê nenhuma cidade.");
      expect(html).not.toContain("<table");
    });
  });
});
