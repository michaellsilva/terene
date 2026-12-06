import database from "#infra/database.js";
import orchestrator from "#tests/orchestrator.js";
import seed from "#tests/seed.js";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

async function insertReading({
  status,
  passes = 2,
  totals,
  unknownStatuses,
  error,
  at,
}) {
  await database.query({
    text: `
      INSERT INTO readings (
        status, city_code, passes, contract_count, totals, unknown_statuses, error,
        created_at, started_at, finished_at
      )
      VALUES ($1, '10', $7, $2, $3, $4, $5, $6::timestamptz - interval '1 minute', $6::timestamptz - interval '50 seconds', $6);
    `,
    values: [
      status,
      totals ? totals.reduce((sum, { count }) => sum + count, 0) : null,
      totals ? JSON.stringify(totals) : null,
      unknownStatuses ? JSON.stringify(unknownStatuses) : null,
      error ? JSON.stringify(error) : null,
      at,
      passes,
    ],
  });
}

describe("GET /", () => {
  describe("Anonymous user", () => {
    test("Goes to the login, and back here after it", async () => {
      const response = await fetch("http://localhost:3000/", {
        redirect: "manual",
      });

      expect(response.status).toBe(307);
      expect(response.headers.get("location")).toBe("/login?next=%2F");
    });
  });

  describe("Default user", () => {
    describe("Opening the summary", () => {
      test("With no readings yet", async () => {
        const response = await fetch(
          "http://localhost:3000/",
          await orchestrator.asOperator(),
        );
        expect(response.status).toBe(200);

        const html = await response.text();

        expect(html).toContain("Conferência de contratos");
        expect(html).toContain("Nenhuma leitura concluída ainda.");
        expect(html).toContain(
          "Nenhuma leitura ainda. Clique em Ler agora para fazer a primeira.",
        );
      });

      test("With a finished reading", async () => {
        await insertReading({
          status: "done",
          at: "2026-12-01T13:00:00Z",
          unknownStatuses: [],
          totals: [
            { development: "Jardim Beta", status: "pending", count: 1 },
            { development: "Residencial Alfa", status: "approved", count: 3 },
            { development: "Residencial Alfa", status: "awaiting", count: 1 },
            { development: "Residencial Alfa", status: "cancelled", count: 1 },
          ],
        });

        const response = await fetch(
          "http://localhost:3000/",
          await orchestrator.asOperator(),
        );
        expect(response.status).toBe(200);

        const html = await response.text();

        // 13:00 UTC is 10:00 in Brasília, and the cancelled contract stays out of the total
        expect(html).toContain(
          "Posição de 01/12 às 10h00 · 5 contratos em 2 empreendimentos",
        );
        expect(html).toContain(">Residencial Alfa</h2>");
        expect(html).toContain(">Jardim Beta</h2>");
        expect(html).toContain(">75,0%</td>");
        expect(html).toContain("1 contrato cancelado fica fora do total.");
        expect(html.indexOf(">Residencial Alfa</h2>")).toBeLessThan(
          html.indexOf(">Jardim Beta</h2>"),
        );
      });

      test("With a reading that failed after the finished one", async () => {
        await insertReading({
          status: "failed",
          at: "2026-12-01T14:00:00Z",
          error: {
            name: "SourceError",
            message: "O sistema de origem recusou o login do robô.",
            action:
              "Confira SOURCE_LOGIN e SOURCE_PASSWORD no .env.local: a senha pode ter mudado.",
          },
        });

        const response = await fetch(
          "http://localhost:3000/",
          await orchestrator.asOperator(),
        );
        expect(response.status).toBe(200);

        const html = await response.text();

        expect(html).toContain(
          "A leitura de 01/12 às 10h59 falhou. O sistema de origem recusou o login do robô. Confira SOURCE_LOGIN e SOURCE_PASSWORD no .env.local: a senha pode ter mudado. Os números abaixo são da última leitura completa.",
        );
        expect(html).toContain("Posição de 01/12 às 10h00");
      });

      test("With status codes the profile does not know", async () => {
        await insertReading({
          status: "done",
          at: "2026-12-01T15:00:00Z",
          unknownStatuses: [999],
          totals: [
            { development: "Residencial Alfa", status: "approved", count: 1 },
            { development: "Residencial Alfa", status: "unknown", count: 1 },
          ],
        });

        const response = await fetch(
          "http://localhost:3000/",
          await orchestrator.asOperator(),
        );
        expect(response.status).toBe(200);

        const html = await response.text();

        expect(html).toContain("Posição de 01/12 às 12h00");
        expect(html).toContain(
          "A última leitura trouxe status que o perfil não conhece (códigos 999).",
        );
        expect(html).toContain("Status desconhecido");
        expect(html).not.toContain("falhou.");
      });

      test("With a reading that did not close", async () => {
        await insertReading({
          status: "mismatched",
          passes: 4,
          at: "2026-12-01T16:00:00Z",
        });

        const response = await fetch(
          "http://localhost:3000/",
          await orchestrator.asOperator(),
        );
        expect(response.status).toBe(200);

        const html = await response.text();

        expect(html).toContain(
          "A leitura de 01/12 às 12h59 não fechou: entraram ou saíram contratos da lista durante as 4 passadas. Tente de novo em alguns minutos. Os números abaixo são da última leitura completa.",
        );
        expect(html).toContain("Posição de 01/12 às 12h00");
      });
    });

    describe("Opening the contracts of a status", () => {
      test("Links each status to its contracts and counts the approved ones lacking a signature", async () => {
        const readingId = await seed.insertDoneReading({
          totals: [
            { development: "Vila Gama", status: "approved", count: 3 },
            { development: "Vila Gama", status: "pending", count: 1 },
          ],
        });
        await seed.insertContracts(readingId, [
          [
            21,
            "Vila Gama",
            "QD 1 LT 1",
            "Ana Corretora",
            "Bia Atendente",
            "approved",
            "missing_broker",
          ],
          [
            22,
            "Vila Gama",
            "QD 1 LT 2",
            "Ana Corretora",
            "Bia Atendente",
            "approved",
            "missing_buyer",
          ],
          [
            23,
            "Vila Gama",
            "QD 1 LT 3",
            "Ana Corretora",
            "Bia Atendente",
            "approved",
            "signed",
          ],
          [
            24,
            "Vila Gama",
            "QD 1 LT 4",
            "Ana Corretora",
            "Bia Atendente",
            "pending",
            null,
          ],
        ]);

        const response = await fetch(
          "http://localhost:3000/",
          await orchestrator.asOperator(),
        );
        expect(response.status).toBe(200);

        const html = await response.text();

        expect(html).toContain(
          'href="/contratos?empreendimento=Vila+Gama&amp;status=approved"',
        );
        expect(html).toContain(
          'href="/contratos?empreendimento=Vila+Gama&amp;status=pending"',
        );
        expect(html).toContain(
          'href="/contratos?empreendimento=Vila+Gama&amp;status=approved&amp;assinatura=pending"',
        );
        expect(html).toContain(
          "2 aprovados sem a assinatura do corretor ou do comprador",
        );
      });
    });
  });
});
