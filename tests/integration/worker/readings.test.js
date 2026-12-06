import database from "#infra/database.js";
import fakeSource from "#tests/fake-source.js";
import orchestrator from "#tests/orchestrator.js";

const { STATUS, sourceContract } = fakeSource;

let source;
let worker;

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
  source = await fakeSource.start();
  worker = await orchestrator.startWorker();
});

afterAll(async () => {
  await orchestrator.stopWorker(worker);
  await source.close();
});

beforeEach(() => {
  source.reset();
});

async function read() {
  const { id } = await orchestrator.requestReading();
  return orchestrator.waitForReading(id);
}

async function savedContracts(codes) {
  const result = await database.query({
    text: "SELECT * FROM contracts WHERE source_code = ANY($1::bigint[]) ORDER BY source_code;",
    values: [codes],
  });
  return result.rows;
}

describe("Worker process", () => {
  describe("Reading the contract list", () => {
    describe("With a list that does not change", () => {
      test("Saves the contracts after two passes that match", async () => {
        source.setContracts([
          sourceContract(1),
          sourceContract(2, {
            review: { status: STATUS.approvedWithPending },
            reviewer: null,
          }),
          sourceContract(3, { review: { status: STATUS.pending } }),
          sourceContract(4, {
            development: { name: "Jardim Beta" },
            review: null,
            broker: null,
          }),
          sourceContract(5, {
            development: { name: "Jardim Beta" },
            review: { status: STATUS.cancelled },
          }),
        ]);

        const reading = await read();

        expect(reading).toEqual({
          id: reading.id,
          status: "done",
          city_code: "10",
          passes: 2,
          contract_count: 5,
          totals: [
            { development: "Jardim Beta", status: "awaiting", count: 1 },
            { development: "Jardim Beta", status: "cancelled", count: 1 },
            { development: "Residencial Alfa", status: "approved", count: 1 },
            {
              development: "Residencial Alfa",
              status: "approved_with_pending",
              count: 1,
            },
            { development: "Residencial Alfa", status: "pending", count: 1 },
          ],
          unknown_statuses: [],
          error: null,
          created_at: reading.created_at,
          started_at: reading.started_at,
          finished_at: reading.finished_at,
          // The chats of the contracts with a pendência: 2 and 3
          chat_total: 2,
          chat_read: 2,
          chat_failed: 0,
          chat_finished_at: reading.chat_finished_at,
          chat_error: null,
        });
        expect(Date.parse(reading.started_at)).toBeGreaterThanOrEqual(
          Date.parse(reading.created_at),
        );
        expect(Date.parse(reading.finished_at)).toBeGreaterThanOrEqual(
          Date.parse(reading.started_at),
        );

        const contracts = await savedContracts([1, 2, 3, 4, 5]);

        expect(contracts).toHaveLength(5);
        expect(contracts[3]).toEqual({
          id: contracts[3].id,
          source_code: "4",
          city_code: "10",
          development: "Jardim Beta",
          identifier: "QD 01 LT 04",
          client_name: "Cliente 4",
          seller: "vendedor.teste",
          broker: null,
          reviewer: "Conferente Teste",
          // 10:00 in Brasília, where the source keeps its dates without an offset
          sent_at: new Date("2026-12-01T13:00:00.000Z"),
          status: "awaiting",
          source_status: null,
          first_seen_at: contracts[3].first_seen_at,
          last_seen_at: contracts[3].last_seen_at,
          last_reading_id: reading.id,
          refreshed_at: null,
        });
        expect(contracts.map((contract) => contract.status)).toEqual([
          "approved",
          "approved_with_pending",
          "pending",
          "awaiting",
          "cancelled",
        ]);
        expect(contracts[1].reviewer).toBeNull();
        expect(contracts[1].source_status).toBe(STATUS.approvedWithPending);

        expect(source.state.signIns).toBe(1);
        expect(source.state.listBodies.slice(0, 3)).toEqual([
          { range: "year", city: "10", text: "", page: 1, size: 2 },
          { range: "year", city: "10", text: "", page: 2, size: 2 },
          { range: "year", city: "10", text: "", page: 3, size: 2 },
        ]);
        expect(new Set(source.state.requests)).toEqual(
          new Set([
            "POST /sign-in",
            "POST /contracts",
            "GET /chat?module=1&key=2&size=500",
            "GET /chat?module=1&key=3&size=500",
          ]),
        );
      });
    });

    describe("With a list that changes while it is read", () => {
      test("Keeps the newest status when one changes between passes", async () => {
        source.setContracts([sourceContract(11), sourceContract(12)]);
        source.state.onPage = ({ pass, page }) => {
          if (pass === 2 && page === 1) {
            source.setContracts([
              sourceContract(11, { review: { status: STATUS.pending } }),
              sourceContract(12),
            ]);
          }
        };

        const reading = await read();

        expect(reading.status).toBe("done");
        expect(reading.passes).toBe(2);

        const [changed] = await savedContracts([11]);
        expect(changed.status).toBe("pending");
      });

      test("Reads again when a contract comes in between passes", async () => {
        source.setContracts([sourceContract(14), sourceContract(15)]);
        source.state.onPage = ({ pass, page }) => {
          if (pass === 2 && page === 1) {
            source.setContracts([
              ...source.state.contracts,
              sourceContract(16),
            ]);
          }
        };

        const reading = await read();

        expect(reading.status).toBe("done");
        expect(reading.passes).toBe(3);
        expect(reading.contract_count).toBe(3);
      });

      test("Discards a pass in which a contract moved to another page", async () => {
        source.setContracts([
          sourceContract(21),
          sourceContract(22),
          sourceContract(23),
        ]);
        source.state.onPage = ({ pass, page }) => {
          // A new contract on top pushes contract 22 to page 2, so the first pass reads it twice
          if (pass === 1 && page === 2) {
            source.setContracts([
              sourceContract(20),
              ...source.state.contracts,
            ]);
          }
        };

        const reading = await read();

        expect(reading.status).toBe("done");
        expect(reading.passes).toBe(3);
        expect(reading.contract_count).toBe(4);
      });

      test("Gives up after four passes that never list the same contracts", async () => {
        source.setContracts([sourceContract(31), sourceContract(32)]);
        source.state.onPage = ({ pass, page }) => {
          // A new contract comes in before every pass
          if (page === 1) {
            source.setContracts([
              ...source.state.contracts,
              sourceContract(32 + pass),
            ]);
          }
        };

        const reading = await read();

        expect(reading.status).toBe("mismatched");
        expect(reading.passes).toBe(4);
        expect(reading.totals).toBeNull();
        expect(reading.error).toBeNull();
        expect(await savedContracts([31, 32, 33, 34, 35, 36])).toEqual([]);
      });
    });

    describe("With a session that expires", () => {
      test("Signs in again and goes on", async () => {
        source.setContracts([
          sourceContract(41),
          sourceContract(42),
          sourceContract(43),
        ]);
        source.state.onPage = ({ pass, page }) => {
          if (pass === 1 && page === 1) {
            source.expireSessions();
          }
        };

        const reading = await read();

        expect(reading.status).toBe("done");
        expect(reading.contract_count).toBe(3);
        expect(source.state.signIns).toBe(2);
      });
    });

    describe("With a network failure", () => {
      test("Tries the call again", async () => {
        source.setContracts([sourceContract(51)]);
        source.dropNextRequests(1);

        const reading = await read();

        expect(reading.status).toBe("done");
        expect(reading.contract_count).toBe(1);
      });

      test("Fails when the source does not answer three times", async () => {
        source.dropNextRequests(3);

        const reading = await read();

        expect(reading.status).toBe("failed");
        expect(reading.error).toEqual({
          name: "ServiceError",
          message: "O sistema de origem não respondeu.",
          action: "Verifique se o serviço está disponível.",
        });
      });
    });

    describe("With a login the source refuses", () => {
      test("Fails and says what to check", async () => {
        source.state.rejectLogin = true;

        const reading = await read();

        expect(reading.status).toBe("failed");
        expect(reading.passes).toBe(0);
        expect(reading.error).toEqual({
          name: "SourceError",
          message: "O sistema de origem recusou o login do robô.",
          action:
            "Confira SOURCE_LOGIN e SOURCE_PASSWORD no .env.local: a senha pode ter mudado.",
        });
      });
    });

    describe("With an answer in an unexpected format", () => {
      test("Fails and names the field", async () => {
        source.setContracts([sourceContract(61, { unit: null })]);

        const reading = await read();

        expect(reading.status).toBe("failed");
        expect(reading.error).toEqual({
          name: "SourceError",
          message:
            "O sistema de origem respondeu num formato inesperado (campos: identifier).",
          action:
            "As consultas podem ter mudado: confira o perfil apontado por SOURCE_PROFILE.",
        });
        expect(await savedContracts([61])).toEqual([]);
      });
    });

    describe("With runs of spaces inside the text", () => {
      test("Saves the text with single spaces, as the source's screen shows it", async () => {
        source.setContracts([
          sourceContract(65, {
            development: { name: " Residencial   Alfa " },
            unit: "QD 032                            LT 008",
            broker: { name: "Corretor   Teste" },
          }),
        ]);

        const reading = await read();

        expect(reading.status).toBe("done");

        const [contract] = await savedContracts([65]);
        expect(contract.development).toBe("Residencial Alfa");
        expect(contract.identifier).toBe("QD 032 LT 008");
        expect(contract.broker).toBe("Corretor Teste");
      });
    });

    describe("With a status code the profile does not know", () => {
      test("Saves the contract as unknown and lists the code", async () => {
        source.setContracts([
          sourceContract(71, { review: { status: 999 } }),
          sourceContract(72),
        ]);

        const reading = await read();

        expect(reading.status).toBe("done");
        expect(reading.unknown_statuses).toEqual([999]);
        expect(reading.totals).toEqual([
          { development: "Residencial Alfa", status: "approved", count: 1 },
          { development: "Residencial Alfa", status: "unknown", count: 1 },
        ]);

        const [unknown] = await savedContracts([71]);
        expect(unknown.status).toBe("unknown");
        expect(unknown.source_status).toBe(999);
      });
    });

    describe("Reading the same contracts again", () => {
      test("Records each status change once", async () => {
        source.setContracts([
          sourceContract(81, { review: { status: STATUS.inReview } }),
          sourceContract(82),
        ]);
        const first = await read();

        source.setContracts([
          sourceContract(81, { review: { status: STATUS.pending } }),
          sourceContract(82),
        ]);
        const second = await read();

        const changes = await database.query(`
          SELECT contracts.source_code, changes.reading_id, changes.previous_status, changes.status
          FROM contract_status_changes AS changes
          JOIN contracts ON contracts.id = changes.contract_id
          WHERE contracts.source_code IN (81, 82)
          ORDER BY changes.seen_at, contracts.source_code;
        `);

        expect(changes.rows).toEqual([
          {
            source_code: "81",
            reading_id: first.id,
            previous_status: null,
            status: "in_review",
          },
          {
            source_code: "82",
            reading_id: first.id,
            previous_status: null,
            status: "approved",
          },
          {
            source_code: "81",
            reading_id: second.id,
            previous_status: "in_review",
            status: "pending",
          },
        ]);

        const [contract] = await savedContracts([81]);
        expect(contract.last_reading_id).toBe(second.id);
        expect(contract.first_seen_at.getTime()).toBeLessThan(
          contract.last_seen_at.getTime(),
        );
      });
    });
  });
});
