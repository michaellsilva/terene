import database from "#infra/database.js";
import fakeSource from "#tests/fake-source.js";
import orchestrator from "#tests/orchestrator.js";

const { CITY, STATUS, sourceContract } = fakeSource;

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

beforeEach(async () => {
  source.reset();
  await database.query(
    "TRUNCATE readings, contracts, contract_integrations, contract_status_changes, sheet_syncs, signature_sweeps, contract_signatures, contract_pendencies, contract_refreshes, contract_actions, audit_runs, contract_audits, contract_reviews, bot_reviews, review_feedback, source_usage, bot_attendances, bot_attendance_steps;",
  );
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
      test("Saves the contracts after a pass that closes", async () => {
        source.setContracts([
          sourceContract(1),
          sourceContract(2, {
            review: { status: STATUS.approvedWithPending },
            reviewer: null,
          }),
          sourceContract(3, { review: { status: STATUS.pending } }),
          sourceContract(4, {
            development: { id: 2, name: "Jardim Beta" },
            review: null,
            broker: null,
            reviewer: { id: 501, name: "Conferente Teste" },
          }),
          sourceContract(5, {
            development: { id: 2, name: "Jardim Beta" },
            review: { status: STATUS.cancelled },
          }),
        ]);

        const reading = await read();

        expect(reading).toEqual({
          id: reading.id,
          status: "done",
          only_cities: null,
          cities: [
            {
              code: "10",
              developments: [],
              launch_date: null,
              name: "Cidade Alfa",
              status: "done",
              passes: 1,
              contract_count: 5,
              chat_total: 2,
              chat_read: 2,
              chat_failed: 0,
              unknown_statuses: [],
            },
          ],
          passes: 1,
          contract_count: 5,
          totals: [
            {
              city: "Cidade Alfa",
              development: "Jardim Beta",
              status: "awaiting",
              count: 1,
            },
            {
              city: "Cidade Alfa",
              development: "Jardim Beta",
              status: "cancelled",
              count: 1,
            },
            {
              city: "Cidade Alfa",
              development: "Residencial Alfa",
              status: "approved",
              count: 1,
            },
            {
              city: "Cidade Alfa",
              development: "Residencial Alfa",
              status: "approved_with_pending",
              count: 1,
            },
            {
              city: "Cidade Alfa",
              development: "Residencial Alfa",
              status: "pending",
              count: 1,
            },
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
          city_name: "Cidade Alfa",
          development: "Jardim Beta",
          identifier: "QD 01 LT 04",
          client_name: "Cliente 4",
          seller: "vendedor.teste",
          broker: null,
          reviewer: "Conferente Teste",
          reviewer_code: "501",
          returned_from: null,
          returned_from_code: null,
          // 10:00 in Brasília, where the source keeps its dates without an offset
          sent_at: new Date("2026-12-01T13:00:00.000Z"),
          status: "awaiting",
          source_status: null,
          status_since: null,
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
        // The source may not say the code
        expect(contracts[2].reviewer_code).toBeNull();
        expect(contracts[1].source_status).toBe(STATUS.approvedWithPending);

        expect(source.state.signIns).toBe(1);
        expect(source.state.listBodies).toEqual([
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

    describe("With the time each contract entered its status", () => {
      test("Saves it as an instant, and nothing when the source does not say a real one", async () => {
        source.setContracts([
          // The source writes Brasília's time without an offset
          sourceContract(701, {
            review: { status: STATUS.approved, since: "2026-12-05T11:25:34" },
          }),
          sourceContract(702, {
            review: {
              status: STATUS.approved,
              since: "2026-12-05T23:40:00.123",
            },
          }),
          sourceContract(703),
          // How the source writes a date it does not have
          sourceContract(704, {
            review: { status: STATUS.approved, since: "0001-01-01T00:00:00" },
          }),
          sourceContract(705, {
            review: { status: STATUS.approved, since: "yesterday" },
          }),
          sourceContract(706, { review: null }),
        ]);

        expect((await read()).status).toBe("done");

        const since = (
          await savedContracts([701, 702, 703, 704, 705, 706])
        ).map((contract) => contract.status_since?.toISOString() ?? null);
        expect(since).toEqual([
          "2026-12-05T14:25:34.000Z",
          "2026-12-06T02:40:00.123Z",
          null,
          null,
          null,
          null,
        ]);
      });

      test("Follows the contract to its next status", async () => {
        source.setContracts([
          sourceContract(711, {
            review: { status: STATUS.inReview, since: "2026-12-05T09:00:00" },
          }),
        ]);
        await read();
        source.setContracts([
          sourceContract(711, {
            review: { status: STATUS.approved, since: "2026-12-05T10:30:00" },
          }),
        ]);
        await read();

        const [contract] = await savedContracts([711]);
        expect(contract.status).toBe("approved");
        expect(contract.status_since.toISOString()).toBe(
          "2026-12-05T13:30:00.000Z",
        );
      });
    });

    describe("With a list that changes while it is read", () => {
      test("Reads again to confirm that contracts are gone, and keeps the newest status", async () => {
        source.setContracts([
          sourceContract(11),
          sourceContract(12),
          sourceContract(13),
        ]);
        expect((await read()).passes).toBe(1);

        // 13 leaves the list, and 11 changes status between the two passes
        source.setContracts([sourceContract(11), sourceContract(12)]);
        const before = source.state.passes;
        source.state.onPage = ({ pass, page }) => {
          if (pass === before + 2 && page === 1) {
            source.setContracts([
              sourceContract(11, { review: { status: STATUS.pending } }),
              sourceContract(12),
            ]);
          }
        };

        const reading = await read();

        expect(reading).toMatchObject({
          status: "done",
          passes: 2,
          contract_count: 2,
        });

        const contracts = await savedContracts([11, 12, 13]);

        expect(contracts.map((contract) => contract.status)).toEqual([
          "pending",
          "approved",
          "approved",
        ]);
        expect(
          contracts.map((contract) => contract.last_reading_id === reading.id),
        ).toEqual([true, true, false]);
      });

      test("Does not lose a contract that only one pass left out", async () => {
        const contracts = [sourceContract(14), sourceContract(15)];
        source.setContracts(contracts);
        await read();

        source.setContracts([sourceContract(14)]);
        const before = source.state.passes;
        source.state.onPage = ({ pass, page }) => {
          if (pass === before + 2 && page === 1) {
            source.setContracts(contracts);
          }
        };

        expect(await read()).toMatchObject({
          status: "done",
          passes: 2,
          contract_count: 2,
        });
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
        expect(reading.passes).toBe(2);
        expect(reading.contract_count).toBe(4);
      });

      test("Gives up after four passes that never close", async () => {
        source.setContracts([
          sourceContract(31),
          sourceContract(32),
          sourceContract(33),
        ]);
        source.state.onPage = ({ pass, page }) => {
          // A new contract on top in the middle of every pass
          if (page === 2) {
            source.setContracts([
              sourceContract(33 + pass),
              ...source.state.contracts,
            ]);
          }
        };

        const reading = await read();

        expect(reading.status).toBe("mismatched");
        expect(reading.passes).toBe(4);
        expect(reading.cities).toEqual([
          {
            code: "10",
            developments: [],
            launch_date: null,
            name: "Cidade Alfa",
            status: "mismatched",
            passes: 4,
            contract_count: null,
          },
        ]);
        expect(reading.totals).toBeNull();
        expect(reading.error).toBeNull();
        expect(await savedContracts([31, 32, 33, 34, 35, 36, 37])).toEqual([]);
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
        expect(reading.cities).toBeNull();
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
            development: { id: 1, name: " Residencial   Alfa " },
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
        expect(reading.cities[0].unknown_statuses).toEqual([999]);
        expect(reading.totals).toEqual([
          {
            city: "Cidade Alfa",
            development: "Residencial Alfa",
            status: "approved",
            count: 1,
          },
          {
            city: "Cidade Alfa",
            development: "Residencial Alfa",
            status: "unknown",
            count: 1,
          },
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

    // Each test runs a worker of its own, with the SOURCE_CITIES it needs
    describe("With more than one city", () => {
      const BETA = { id: "20", name: "Cidade Beta" };

      beforeAll(async () => {
        await orchestrator.stopWorker(worker);
      });

      afterAll(async () => {
        worker = await orchestrator.startWorker();
      });

      async function readWith(cities, env = {}) {
        const cityWorker = await orchestrator.startWorker({
          env: { SOURCE_CITIES: cities, ...env },
        });

        try {
          return await read();
        } finally {
          await orchestrator.stopWorker(cityWorker);
        }
      }

      test("Reads each city in turn, and of a city with developments only those", async () => {
        source.setContracts([
          sourceContract(101),
          sourceContract(102, { review: { status: STATUS.inReview } }),
          sourceContract(201, {
            city: BETA,
            development: { id: 7, name: "Jardim Delta" },
          }),
          // Out of the developments of the city in SOURCE_CITIES
          sourceContract(202, {
            city: BETA,
            development: { id: 9, name: "Vila Épsilon" },
          }),
          sourceContract(203, {
            city: BETA,
            development: { id: 8, name: "Jardim Oeste" },
            review: { status: STATUS.pending },
          }),
          // A city out of SOURCE_CITIES
          sourceContract(301, { city: { id: "30", name: "Cidade Gama" } }),
        ]);

        const reading = await readWith(" 10 , 20:7+8 ");

        expect(reading).toMatchObject({
          status: "done",
          cities: [
            {
              code: "10",
              developments: [],
              launch_date: null,
              name: CITY.name,
              status: "done",
              passes: 1,
              contract_count: 2,
              // Each city counts its own chats, for the accounts that see some cities
              chat_total: 0,
              chat_read: 0,
              chat_failed: 0,
              unknown_statuses: [],
            },
            {
              code: "20",
              developments: ["7", "8"],
              launch_date: null,
              name: "Cidade Beta",
              status: "done",
              passes: 1,
              contract_count: 2,
              chat_total: 1,
              chat_read: 1,
              chat_failed: 0,
              unknown_statuses: [],
            },
          ],
          passes: 2,
          contract_count: 4,
          totals: [
            {
              city: "Cidade Alfa",
              development: "Residencial Alfa",
              status: "approved",
              count: 1,
            },
            {
              city: "Cidade Alfa",
              development: "Residencial Alfa",
              status: "in_review",
              count: 1,
            },
            {
              city: "Cidade Beta",
              development: "Jardim Delta",
              status: "approved",
              count: 1,
            },
            {
              city: "Cidade Beta",
              development: "Jardim Oeste",
              status: "pending",
              count: 1,
            },
          ],
          // The chat of the contract with a pendência, in Cidade Beta
          chat_total: 1,
          chat_read: 1,
        });

        const contracts = await savedContracts([101, 102, 201, 202, 203, 301]);

        expect(
          contracts.map(({ source_code, city_code, city_name }) => [
            source_code,
            city_code,
            city_name,
          ]),
        ).toEqual([
          ["101", "10", "Cidade Alfa"],
          ["102", "10", "Cidade Alfa"],
          ["201", "20", "Cidade Beta"],
          ["203", "20", "Cidade Beta"],
        ]);
        // One city after the other: one page of two contracts in Cidade Alfa, two pages in Cidade Beta,
        // where the contract left out is read too
        expect(source.state.listBodies.map((body) => body.city)).toEqual([
          "10",
          "20",
          "20",
        ]);
      });

      test("Saves nothing when one city does not close", async () => {
        source.setContracts([
          sourceContract(111),
          ...[211, 212, 213].map((id) => sourceContract(id, { city: BETA })),
        ]);
        source.state.onPage = ({ page, city }) => {
          // A new contract on top of Cidade Beta in the middle of each of its passes
          if (city === BETA.id && page === 2) {
            source.setContracts([
              sourceContract(213 + source.state.passes, { city: BETA }),
              ...source.state.contracts,
            ]);
          }
        };

        const reading = await readWith("10,20");

        expect(reading.status).toBe("mismatched");
        expect(reading.passes).toBe(5);
        expect(reading.cities).toEqual([
          {
            code: "10",
            developments: [],
            launch_date: null,
            name: "Cidade Alfa",
            status: "done",
            passes: 1,
            contract_count: 1,
          },
          {
            code: "20",
            developments: [],
            launch_date: null,
            name: "Cidade Beta",
            status: "mismatched",
            passes: 4,
            contract_count: null,
          },
        ]);
        expect(reading.totals).toBeNull();
        expect(await savedContracts([111, 211])).toEqual([]);
      });

      test("Fails when SOURCE_CITIES is not in the format", async () => {
        for (const cities of ["10,20,10", "10;20", "10:"]) {
          const reading = await readWith(cities);

          expect(reading.status).toBe("failed");
          expect(reading.error).toEqual({
            name: "SourceError",
            message: "SOURCE_CITIES está num formato que o Terene não entende.",
            action:
              'Use os códigos das cidades separados por vírgula, cada cidade uma vez. Para ler só alguns empreendimentos de uma cidade, ponha os códigos deles depois de ":", separados por "+": 10,20:7+8.',
          });
        }

        expect(source.state.signIns).toBe(0);
      });

      test("Keeps the launch date of each city, where the reports start", async () => {
        source.setContracts([
          sourceContract(101),
          sourceContract(201, { city: BETA }),
        ]);

        const reading = await readWith("10,20", {
          SOURCE_LAUNCH_DATES: " 20:2026-11-24 ",
        });

        expect(reading.status).toBe("done");
        expect(
          reading.cities.map(({ code, launch_date }) => ({
            code,
            launch_date,
          })),
        ).toEqual([
          { code: "10", launch_date: null },
          { code: "20", launch_date: "2026-11-24" },
        ]);
      });

      test("Fails when SOURCE_LAUNCH_DATES is not in the format", async () => {
        // A day the calendar does not have, a city out of SOURCE_CITIES, and a city without its date
        for (const dates of [
          "20:2026-02-30",
          "30:2026-12-01",
          "10,20:2026-12-01",
        ]) {
          const reading = await readWith("10,20", {
            SOURCE_LAUNCH_DATES: dates,
          });

          expect(reading.status).toBe("failed");
          expect(reading.error).toEqual({
            name: "SourceError",
            message:
              "SOURCE_LAUNCH_DATES está num formato que o Terene não entende.",
            action:
              'Para cada cidade de SOURCE_CITIES que tem lançamento, ponha o código, ":" e a data do lançamento, separados por vírgula: 10:2026-12-01,20:2026-11-24.',
          });
        }

        expect(source.state.signIns).toBe(0);
      });
    });
  });
});
