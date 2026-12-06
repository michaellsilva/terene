import database from "#infra/database.js";
import orchestrator from "#tests/orchestrator.js";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

async function insertReading(at) {
  const result = await database.query({
    text: "INSERT INTO readings (status, city_code, passes, contract_count, totals, unknown_statuses, created_at, started_at, finished_at) VALUES ('done', '10', 2, 0, '[]', '[]', $1, $1, $1) RETURNING id;",
    values: [at],
  });
  return result.rows[0].id;
}

async function insertSync({ mode, status, readingId, at, ...fields }) {
  const columns = Object.keys(fields);
  const result = await database.query({
    text: `
      INSERT INTO sheet_syncs (mode, status, reading_id, reading_finished_at, created_at, started_at, finished_at${columns.map((column) => `, ${column}`).join("")})
      SELECT $1, $2, readings.id, readings.finished_at, $4::timestamptz - interval '1 minute', $4::timestamptz - interval '50 seconds', $4${columns.map((_, index) => `, $${index + 5}`).join("")}
      FROM readings WHERE readings.id = $3
      RETURNING id;
    `,
    values: [
      mode,
      status,
      readingId,
      at,
      ...columns.map((column) =>
        typeof fields[column] === "object" && fields[column] !== null
          ? JSON.stringify(fields[column])
          : fields[column],
      ),
    ],
  });
  return result.rows[0].id;
}

// The write button is only for whoever may write in the spreadsheet
async function getPage(as = orchestrator.asSheetWriter) {
  const response = await fetch("http://localhost:3000/planilha", await as());
  expect(response.status).toBe(200);
  return response.text();
}

const newRows = [
  {
    code: 4,
    development: "Residencial Alfa",
    seller: "Bruno Alves",
    identifier: "QUADRA 141A LOTE 004",
    client: "Cliente 4",
    status: "approved_with_pending",
  },
  {
    code: 3,
    development: "Residencial Alfa",
    seller: "carlos lima",
    identifier: "QUADRA 01 LOTE 03",
    client: "Cliente 3",
    status: "pending",
  },
  {
    code: 2,
    development: "Residencial Alfa",
    seller: "Élida Souza",
    identifier: "QUADRA 01 LOTE 02",
    client: "Bruna Costa",
    status: "approved",
  },
];

describe("GET /planilha", () => {
  describe("Anonymous user", () => {
    test("Goes to the login, and back here after it", async () => {
      const response = await fetch("http://localhost:3000/planilha", {
        redirect: "manual",
      });

      expect(response.status).toBe(307);
      expect(response.headers.get("location")).toBe("/login?next=%2Fplanilha");
    });
  });

  describe("Default user", () => {
    describe("Opening the review spreadsheet page", () => {
      let readingId;

      test("With no readings yet", async () => {
        const html = await getPage();

        expect(html).toContain("Planilha da 2ª conferência");
        expect(html).toContain(
          "Residencial Alfa · aba Revisão de testes · nenhuma leitura concluída",
        );
        expect(html).toContain(
          "Ainda não há leitura concluída para comparar. Clique em Ler agora na conferência de contratos e volte aqui.",
        );
        expect(html).toContain("Nenhuma simulação ainda.");
      });

      test("With a finished simulation", async () => {
        readingId = await insertReading("2026-12-01T13:00:00Z");
        await insertSync({
          mode: "simulation",
          status: "done",
          readingId,
          at: "2026-12-01T13:05:00Z",
          sheet_row_count: 1046,
          eligible_count: 1050,
          new_rows: newRows,
          skipped: [
            {
              code: 30,
              identifier: "CASA 12",
              reason: "Identificador fora do padrão QD … LT …",
            },
          ],
          divergences: [
            {
              row: 7,
              identifier: "QUADRA 01 LOTE 11",
              kind: "status",
              description: "Status fora da planilha",
              sheet: "",
              source: "Em conferência",
            },
          ],
          blank_rows: [],
        });

        const html = await getPage();

        // 13:00 UTC is 10:00 in Brasília
        expect(html).toContain(
          "Residencial Alfa · aba Revisão de testes · última leitura de 01/12 às 10h00",
        );
        expect(html).toContain("Simulação de 01/12 às 10h05");
        expect(html).toContain("Com a leitura de 01/12 às 10h00");
        expect(html).toContain("<dd>1.046</dd>");
        expect(html).toContain("<dd>1.050</dd>");
        expect(html).toContain("Gravar 3 linhas na planilha");
        expect(html).toContain("Aprovado com pendência");
        expect(html).toContain("QUADRA 141A LOTE 004");
        expect(html.indexOf("Bruno Alves")).toBeLessThan(
          html.indexOf("carlos lima"),
        );
        expect(html).toContain("Status fora da planilha");
        expect(html).toContain("Fora da planilha");
        expect(html).toContain("Identificador fora do padrão QD … LT …");
        expect(html).not.toContain("Nenhuma simulação ainda.");
        expect(html).not.toContain(
          "Gravar na planilha é só para quem tem a permissão de gravação.",
        );
      });

      test("With a finished simulation, without the feature to write", async () => {
        const html = await getPage(orchestrator.asOperator);

        expect(html).toContain("Simulação de 01/12 às 10h05");
        expect(html).toContain("QUADRA 141A LOTE 004");
        expect(html).not.toContain("Gravar 3 linhas na planilha");
        expect(html).toContain(
          "Gravar na planilha é só para quem tem a permissão de gravação. Peça a um administrador do Terene.",
        );
      });

      test("With a write that failed after the simulation", async () => {
        await insertSync({
          mode: "write",
          status: "failed",
          readingId,
          at: "2026-12-01T13:10:00Z",
          error: {
            name: "SheetError",
            message:
              "A planilha ou a leitura mudou desde a simulação: as linhas novas não são mais as mesmas.",
            action:
              "Simule de novo, confira as linhas e grave a partir da nova simulação.",
          },
        });

        const html = await getPage();

        expect(html).toContain(
          "A gravação de 01/12 às 10h09 falhou. A planilha ou a leitura mudou desde a simulação: as linhas novas não são mais as mesmas. Simule de novo, confira as linhas e grave a partir da nova simulação. O resultado abaixo é o da última comparação concluída.",
        );
        expect(html).toContain("Simulação de 01/12 às 10h05");
      });

      test("With a reading newer than the simulation", async () => {
        await insertReading("2026-12-01T14:00:00Z");

        const html = await getPage();

        expect(html).toContain(
          "Há uma leitura mais nova, de 01/12 às 11h00. Simule de novo antes de gravar.",
        );
        expect(html).not.toContain("Gravar 3 linhas na planilha");
      });

      test("With a finished write", async () => {
        await insertSync({
          mode: "write",
          status: "done",
          readingId,
          at: "2026-12-01T14:20:00Z",
          sheet_row_count: 1046,
          eligible_count: 1049,
          new_rows: newRows,
          skipped: [],
          divergences: [],
          blank_rows: [],
          written_count: 3,
          verification: {
            ok: true,
            first_row: 1048,
            last_row: 1050,
            message: "Linhas 1048 a 1050 conferidas no fim da tabela.",
          },
        });

        const html = await getPage();

        expect(html).toContain("Gravação de 01/12 às 11h20");
        expect(html).toContain(
          "Linhas 1048 a 1050 conferidas no fim da tabela.",
        );
        expect(html).toContain("Linhas gravadas");
        expect(html).toContain("Nenhuma divergência.");
        expect(html).not.toContain("Gravar 3 linhas na planilha");
        expect(html).not.toContain("Há uma leitura mais nova");
      });
    });
  });
});
