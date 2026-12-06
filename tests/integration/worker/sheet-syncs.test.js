import database from "#infra/database.js";
import fakeGoogle from "#tests/fake-google.js";
import fakeSource from "#tests/fake-source.js";
import orchestrator from "#tests/orchestrator.js";

const { STATUS, sourceContract } = fakeSource;
const DEVELOPMENT = process.env.REVIEW_SHEET_DEVELOPMENT;
const DAY_MS = 24 * 60 * 60 * 1000;
const DIVERGENCES_HEADER = [
  "Linha",
  "Identificador",
  "Divergência",
  "Na planilha",
  "No sistema",
  "Leitura",
];
const MOMENT = /^\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}$/;

let source;
let google;
let worker;

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
  source = await fakeSource.start();
  google = await fakeGoogle.start();
  worker = await orchestrator.startWorker();
});

afterAll(async () => {
  await orchestrator.stopWorker(worker);
  await google.close();
  await source.close();
});

beforeEach(async () => {
  source.reset();
  google.reset();
  await database.query(
    "TRUNCATE readings, contracts, contract_status_changes, sheet_syncs, signature_sweeps, contract_signatures, contract_pendencies, contract_refreshes;",
  );
});

async function read(contracts) {
  source.setContracts(contracts);
  const { id } = await orchestrator.requestReading();
  const reading = await orchestrator.waitForReading(id);
  expect(reading.status).toBe("done");
  return reading;
}

async function sync(body) {
  const { id } = await orchestrator.requestSheetSync(body);
  return orchestrator.waitForSheetSync(id);
}

function simulate() {
  return sync({ mode: "simulation" });
}

function write(simulation) {
  return sync({ mode: "write", simulation_id: simulation.id });
}

// A row of the review table, with the columns the reviewers fill after the first four
function sheetRow(identifier, client, seller = "Corretor Teste", rest = []) {
  return [DEVELOPMENT, seller, identifier, client, ...rest];
}

// "2026-11-25T10:00:00", in the source's local format
function daysAgo(days) {
  return new Date(Date.now() - days * DAY_MS)
    .toISOString()
    .replace(/\.\d+Z$/, "");
}

describe("Worker process", () => {
  describe("Comparing the review spreadsheet with the latest reading", () => {
    describe("Simulating", () => {
      test("Lists the eligible contracts missing from the table, in the spreadsheet's order, and writes nothing", async () => {
        const reading = await read([
          sourceContract(1),
          sourceContract(2, {
            broker: { name: "Élida Souza" },
            client: "Bruna Costa",
          }),
          sourceContract(3, {
            broker: { name: "carlos lima" },
            review: { status: STATUS.pending },
          }),
          sourceContract(4, {
            broker: { name: "Bruno Alves" },
            unit: "QD 141A LT 004",
            review: { status: STATUS.approvedWithPending },
          }),
          sourceContract(5, {
            broker: { name: "CARLOS LIMA" },
            client: "Ana Dias",
          }),
          sourceContract(6, { review: { status: STATUS.inReview } }),
          sourceContract(7, { review: null }),
          sourceContract(8, { review: { status: STATUS.corrected } }),
          sourceContract(9, {
            review: { status: STATUS.reviewedAwaitingBroker },
          }),
          sourceContract(10, { review: { status: STATUS.approvedByBroker } }),
          sourceContract(11, { review: { status: STATUS.cancelled } }),
          sourceContract(12, { development: { name: "Jardim Beta" } }),
        ]);
        const existing = sheetRow("QUADRA 1 LOTE 1", "Cliente 1", undefined, [
          "Maria",
          "APROVADO",
        ]);
        google.setTable({ rows: [existing] });

        const result = await simulate();

        expect(result).toEqual({
          id: result.id,
          mode: "simulation",
          status: "done",
          simulation_id: null,
          reading_id: reading.id,
          reading_finished_at: reading.finished_at,
          sheet_row_count: 1,
          eligible_count: 5,
          new_rows: [
            {
              code: 4,
              development: DEVELOPMENT,
              seller: "Bruno Alves",
              identifier: "QUADRA 141A LOTE 004",
              client: "Cliente 4",
              status: "approved_with_pending",
            },
            {
              code: 5,
              development: DEVELOPMENT,
              seller: "CARLOS LIMA",
              identifier: "QUADRA 01 LOTE 05",
              client: "Ana Dias",
              status: "approved",
            },
            {
              code: 3,
              development: DEVELOPMENT,
              seller: "carlos lima",
              identifier: "QUADRA 01 LOTE 03",
              client: "Cliente 3",
              status: "pending",
            },
            {
              code: 2,
              development: DEVELOPMENT,
              seller: "Élida Souza",
              identifier: "QUADRA 01 LOTE 02",
              client: "Bruna Costa",
              status: "approved",
            },
          ],
          skipped: [],
          divergences: [],
          blank_rows: [],
          written_count: null,
          verification: null,
          error: null,
          created_at: result.created_at,
          started_at: result.started_at,
          finished_at: result.finished_at,
        });
        expect(google.state.batchRequests).toEqual([]);
        expect(google.rows()).toEqual([existing]);
        expect(google.tab("Divergências")).toBeNull();
      });

      test("Reports the rows that no longer match the reading", async () => {
        // The first reading still sees 20 and 21; the second, the latest, no longer does
        await read([
          sourceContract(20, { sentAt: daysAgo(10) }),
          sourceContract(21, { sentAt: daysAgo(400) }),
        ]);
        await read([
          sourceContract(11, { review: { status: STATUS.inReview } }),
          sourceContract(12),
          sourceContract(13, { broker: { name: "Corretor Novo" } }),
          sourceContract(14),
          sourceContract(15, { unit: "QD 02 LT 01" }),
          sourceContract(16, { unit: "QD 02 LT 01" }),
          sourceContract(17, {
            client: "JOSÉ DA SILVA",
            broker: { name: "Corretor   Teste" },
          }),
        ]);
        google.setTable({
          rows: [
            sheetRow("QUADRA 01 LOTE 11", "Cliente 11"),
            sheetRow("QUADRA 01 LOTE 12", "Cliente Antigo"),
            sheetRow("QUADRA 01 LOTE 13", "Cliente 13"),
            sheetRow("QUADRA 01 LOTE 14", "Cliente 14"),
            sheetRow("QUADRA 1 LOTE 14", "Cliente 14"),
            sheetRow("QUADRA 02 LOTE 01", "Cliente 15"),
            sheetRow("QUADRA 01 LOTE 17", "Jose da Silva"),
            sheetRow("QUADRA 09 LOTE 09", "Cliente 99"),
            sheetRow("QUADRA 01 LOTE 20", "Cliente 20"),
            sheetRow("QUADRA 01 LOTE 21", "Cliente 21"),
            ["Jardim Beta", "Corretor Teste", "QUADRA 05 LOTE 05", "Cliente 5"],
            ["", "", "", "", "Maria", "APROVADO"],
          ],
        });

        const result = await simulate();

        expect(result.status).toBe("done");
        expect(result.sheet_row_count).toBe(12);
        expect(result.eligible_count).toBe(6);
        expect(result.new_rows).toEqual([]);
        expect(result.divergences).toEqual([
          {
            row: 2,
            identifier: "QUADRA 01 LOTE 11",
            kind: "status",
            description: "Status fora da planilha",
            sheet: "",
            source: "Em conferência",
          },
          {
            row: 3,
            identifier: "QUADRA 01 LOTE 12",
            kind: "client",
            description: "Cliente diferente",
            sheet: "Cliente Antigo",
            source: "Cliente 12",
          },
          {
            row: 4,
            identifier: "QUADRA 01 LOTE 13",
            kind: "seller",
            description: "Vendedor diferente",
            sheet: "Corretor Teste",
            source: "Corretor Novo",
          },
          {
            row: 6,
            identifier: "QUADRA 1 LOTE 14",
            kind: "repeated",
            description:
              "Identificador repetido na planilha (primeiro na linha 5)",
            sheet: "QUADRA 1 LOTE 14",
            source: "",
          },
          {
            row: 7,
            identifier: "QUADRA 02 LOTE 01",
            kind: "duplicate",
            description:
              "Mais de um contrato do sistema com esse identificador",
            sheet: "QUADRA 02 LOTE 01",
            source: "15, 16",
          },
          {
            row: 9,
            identifier: "QUADRA 09 LOTE 09",
            kind: "missing",
            description: "Não está na lista do sistema",
            sheet: "QUADRA 09 LOTE 09",
            source: "",
          },
          {
            row: 10,
            identifier: "QUADRA 01 LOTE 20",
            kind: "gone",
            description: expect.stringMatching(
              /^Saiu da lista do sistema \(visto pela última vez em \d{2}\/\d{2}\/\d{4} \d{2}:\d{2}\)$/,
            ),
            sheet: "QUADRA 01 LOTE 20",
            source: "",
          },
          {
            row: 12,
            identifier: "QUADRA 05 LOTE 05",
            kind: "development",
            description: "Empreendimento diferente do lançamento",
            sheet: "Jardim Beta",
            source: DEVELOPMENT,
          },
          {
            row: 13,
            identifier: "",
            kind: "no_identifier",
            description: "Linha sem identificador",
            sheet: "",
            source: "",
          },
        ]);
        expect(google.state.batchRequests).toEqual([]);
      });

      test("Leaves out the eligible contracts a person needs to look at", async () => {
        await read([
          sourceContract(30, { unit: "CASA 12" }),
          sourceContract(31, { broker: null }),
          sourceContract(32, { unit: "QD 03 LT 01" }),
          sourceContract(33, { unit: "QD 03 LT 01" }),
          sourceContract(34),
        ]);

        const result = await simulate();

        expect(result.status).toBe("done");
        expect(result.eligible_count).toBe(5);
        expect(result.new_rows.map((row) => row.code)).toEqual([34]);
        expect(result.skipped).toEqual([
          {
            code: 30,
            identifier: "CASA 12",
            reason: "Identificador fora do padrão QD … LT …",
          },
          {
            code: 31,
            identifier: "QD 01 LT 31",
            reason: "Contrato sem corretor no sistema",
          },
          {
            code: 32,
            identifier: "QD 03 LT 01",
            reason: "Mais de um contrato do sistema com esse identificador",
          },
          {
            code: 33,
            identifier: "QD 03 LT 01",
            reason: "Mais de um contrato do sistema com esse identificador",
          },
        ]);
      });

      test("Points out blank rows in the middle of the table", async () => {
        await read([sourceContract(1), sourceContract(2)]);
        google.setTable({
          rows: [
            sheetRow("QUADRA 01 LOTE 01", "Cliente 1"),
            [],
            sheetRow("QUADRA 01 LOTE 02", "Cliente 2"),
          ],
          freeRows: 2,
        });

        const result = await simulate();

        expect(result.status).toBe("done");
        expect(result.sheet_row_count).toBe(2);
        expect(result.blank_rows).toEqual([3]);
      });
    });

    describe("Writing", () => {
      test("Appends the simulated rows to the end of the table and rewrites the divergences tab", async () => {
        await read([
          sourceContract(1),
          sourceContract(2, { broker: { name: "Bruno Alves" } }),
          sourceContract(3, { broker: { name: "Ana Prado" } }),
          sourceContract(4),
        ]);
        const existing = sheetRow("QUADRA 01 LOTE 01", "Cliente 1", undefined, [
          "Maria",
          "APROVADO",
          "NÃO",
          "Conferido",
        ]);
        google.setTable({ rows: [existing], freeRows: 1 });

        const simulation = await simulate();
        expect(simulation.new_rows.map((row) => row.code)).toEqual([3, 2, 4]);

        const result = await write(simulation);

        expect(result).toEqual({
          id: result.id,
          mode: "write",
          status: "done",
          simulation_id: simulation.id,
          reading_id: simulation.reading_id,
          reading_finished_at: simulation.reading_finished_at,
          sheet_row_count: 1,
          eligible_count: 4,
          new_rows: simulation.new_rows,
          skipped: [],
          divergences: [],
          blank_rows: [],
          written_count: 3,
          verification: {
            ok: true,
            first_row: 3,
            last_row: 5,
            message: "Linhas 3 a 5 conferidas no fim da tabela.",
          },
          error: null,
          created_at: result.created_at,
          started_at: result.started_at,
          finished_at: result.finished_at,
        });
        expect(google.rows()).toEqual([
          existing,
          [DEVELOPMENT, "Ana Prado", "QUADRA 01 LOTE 03", "Cliente 3"],
          [DEVELOPMENT, "Bruno Alves", "QUADRA 01 LOTE 02", "Cliente 2"],
          [DEVELOPMENT, "Corretor Teste", "QUADRA 01 LOTE 04", "Cliente 4"],
        ]);
        expect(google.tab(process.env.REVIEW_SHEET_TAB).tableRange).toEqual({
          sheetId: 0,
          startRowIndex: 0,
          endRowIndex: 5,
          startColumnIndex: 0,
          endColumnIndex: 8,
        });
        expect(google.tab("Divergências").rows).toEqual([
          DIVERGENCES_HEADER,
          [
            "",
            "",
            "Nenhuma divergência",
            "",
            "",
            expect.stringMatching(MOMENT),
          ],
        ]);

        const next = await simulate();
        expect(next.new_rows).toEqual([]);
        expect(next.sheet_row_count).toBe(4);
      });

      test("Lists the divergences and the contracts left out in their tab", async () => {
        await read([
          sourceContract(1, { review: { status: STATUS.inReview } }),
          sourceContract(2, { unit: "CASA 12" }),
        ]);
        google.setTable({ rows: [sheetRow("QUADRA 01 LOTE 01", "Cliente 1")] });

        const simulation = await simulate();
        const result = await write(simulation);

        expect(result.status).toBe("done");
        expect(result.written_count).toBe(0);
        expect(result.verification).toEqual({
          ok: true,
          message: "Nenhuma linha nova para gravar.",
        });
        expect(google.tab("Divergências").rows).toEqual([
          DIVERGENCES_HEADER,
          [
            "2",
            "QUADRA 01 LOTE 01",
            "Status fora da planilha",
            "",
            "Em conferência",
            expect.stringMatching(MOMENT),
          ],
          [
            "",
            "CASA 12",
            "Não entrou na planilha: Identificador fora do padrão QD … LT …",
            "",
            "CASA 12",
            expect.stringMatching(MOMENT),
          ],
        ]);
        expect(google.rows()).toEqual([
          sheetRow("QUADRA 01 LOTE 01", "Cliente 1"),
        ]);
      });

      test("Refuses when the table changed since the simulation", async () => {
        await read([sourceContract(1), sourceContract(2)]);
        const simulation = await simulate();
        expect(simulation.new_rows.map((row) => row.code)).toEqual([1, 2]);

        // Someone types one of the rows by hand before the write
        const typed = sheetRow("QUADRA 01 LOTE 01", "Cliente 1");
        google.setTable({ rows: [typed] });

        const result = await write(simulation);

        expect(result.status).toBe("failed");
        expect(result.error).toEqual({
          name: "SheetError",
          message:
            "A planilha ou a leitura mudou desde a simulação: as linhas novas não são mais as mesmas.",
          action:
            "Simule de novo, confira as linhas e grave a partir da nova simulação.",
        });
        expect(result.new_rows.map((row) => row.code)).toEqual([2]);
        expect(google.state.batchRequests).toEqual([]);
        expect(google.rows()).toEqual([typed]);
      });

      test("Refuses while the table has a blank row in the middle", async () => {
        await read([sourceContract(1), sourceContract(2), sourceContract(3)]);
        google.setTable({
          rows: [
            sheetRow("QUADRA 01 LOTE 01", "Cliente 1"),
            [],
            [],
            sheetRow("QUADRA 01 LOTE 02", "Cliente 2"),
          ],
        });

        const simulation = await simulate();
        const result = await write(simulation);

        expect(result.status).toBe("failed");
        expect(result.error).toEqual({
          name: "SheetError",
          message:
            "A tabela tem linha em branco no meio (linhas 3 e 4). O Terene só grava depois da última linha preenchida.",
          action:
            "Apague ou preencha essas linhas na planilha, simule de novo e grave.",
        });
        expect(google.state.batchRequests).toEqual([]);
      });

      test("Reports a write Google did not confirm, and the next simulation finds the rows", async () => {
        await read([sourceContract(1), sourceContract(2)]);
        const simulation = await simulate();
        google.dropNextAppend();

        const result = await write(simulation);

        expect(result.status).toBe("failed");
        expect(result.error).toEqual({
          name: "SheetError",
          message:
            "A gravação na planilha não terminou: o Google não confirmou.",
          action:
            "Confira o fim da tabela. Ao gravar de novo, o Terene só acrescenta o que ainda faltar.",
        });
        expect(google.rows()).toHaveLength(2);

        const next = await simulate();
        expect(next.new_rows).toEqual([]);
      });
    });

    describe("With Google answering badly", () => {
      test("Tries a busy Google again", async () => {
        await read([sourceContract(1)]);
        google.failNextCalls(503, 503);

        const result = await simulate();

        expect(result.status).toBe("done");
        expect(result.new_rows.map((row) => row.code)).toEqual([1]);
      });

      test("Renews an access token Google refuses before it expires", async () => {
        await read([sourceContract(1)]);
        google.refuseNextCall();

        const result = await simulate();

        expect(result.status).toBe("done");
        expect(google.state.tokenRequests).toEqual([
          "refresh_token",
          "refresh_token",
        ]);
      });

      test("Fails with a revoked authorization", async () => {
        await read([sourceContract(1)]);
        google.revokeRefreshToken();

        const result = await simulate();

        expect(result.status).toBe("failed");
        expect(result.error).toEqual({
          name: "SheetError",
          message: "A autorização do Google venceu ou foi revogada.",
          action: "Rode npm run sheets:authorize de novo e reinicie o worker.",
        });
      });

      test("Fails when the account cannot open the spreadsheet", async () => {
        await read([sourceContract(1)]);
        google.state.forbidden = true;

        const result = await simulate();

        expect(result.status).toBe("failed");
        expect(result.error).toEqual({
          name: "SheetError",
          message:
            "A conta autorizada não tem permissão para editar a planilha.",
          action:
            "Rode npm run sheets:authorize com a conta que edita a planilha de REVIEW_SHEET_ID.",
        });
      });

      test("Fails when the Sheets API is off in the Google Cloud project", async () => {
        await read([sourceContract(1)]);
        google.state.apiDisabled = true;

        const result = await simulate();

        expect(result.status).toBe("failed");
        expect(result.error).toEqual({
          name: "SheetError",
          message:
            "A Google Sheets API não está ligada no projeto do Google Cloud do Terene.",
          action:
            "Ligue a Google Sheets API no projeto do cliente OAuth e tente de novo.",
        });
      });

      test("Fails when the spreadsheet does not exist", async () => {
        await read([sourceContract(1)]);
        google.state.spreadsheetId = "another-spreadsheet";

        const result = await simulate();

        expect(result.status).toBe("failed");
        expect(result.error).toEqual({
          name: "SheetError",
          message: "A planilha não foi encontrada.",
          action: "Confira REVIEW_SHEET_ID no .env.local.",
        });
      });

      test("Fails when the review tab is missing", async () => {
        await read([sourceContract(1)]);
        google.setTable({ tab: "Outra aba", rows: [] });

        const result = await simulate();

        expect(result.status).toBe("failed");
        expect(result.error).toEqual({
          name: "SheetError",
          message: `A aba "${process.env.REVIEW_SHEET_TAB}" não existe na planilha.`,
          action: "Confira REVIEW_SHEET_TAB no .env.local.",
        });
      });

      test("Fails when the table does not start with the expected columns", async () => {
        await read([sourceContract(1)]);
        google.setTable({
          header: ["Cliente", "Vendedor", "Identificador", "Empreendimento"],
          rows: [],
        });

        const result = await simulate();

        expect(result.status).toBe("failed");
        expect(result.error).toEqual({
          name: "SheetError",
          message:
            "A tabela da planilha não começa pelas colunas Empreendimento, Vendedor, Identificador e Cliente.",
          action:
            "Confira se REVIEW_SHEET_TAB aponta para a aba da 2ª conferência.",
        });
      });
    });

    describe("Without the spreadsheet settings", () => {
      beforeAll(async () => {
        await orchestrator.stopWorker(worker);
        worker = await orchestrator.startWorker({
          env: { GOOGLE_SHEETS_REFRESH_TOKEN: "", REVIEW_SHEET_ID: "" },
        });
      });

      afterAll(async () => {
        await orchestrator.stopWorker(worker);
        worker = await orchestrator.startWorker();
      });

      test("Fails saying which settings are missing", async () => {
        await read([sourceContract(1)]);

        const result = await simulate();

        expect(result.status).toBe("failed");
        expect(result.error).toEqual({
          name: "SheetError",
          message: "O acesso à planilha não está configurado.",
          action:
            "Preencha GOOGLE_SHEETS_REFRESH_TOKEN e REVIEW_SHEET_ID no .env.local e reinicie o worker.",
        });
      });
    });
  });
});
