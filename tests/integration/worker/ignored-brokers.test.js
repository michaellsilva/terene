import retry from "async-retry";
import database from "#infra/database.js";
import fakeSource from "#tests/fake-source.js";
import orchestrator from "#tests/orchestrator.js";

const { STATUS, sourceContract } = fakeSource;
const BETA = { id: "20", name: "Cidade Beta" };
// Two names, with the spaces and the accent a person may type
const IGNORED = { SOURCE_IGNORED_BROKERS: " Ana Souza ; érico" };

let source;

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
  source = await fakeSource.start();
});

afterAll(async () => {
  await source.close();
});

beforeEach(async () => {
  source.reset();
  await database.query(`
    DELETE FROM contract_refreshes;
    DELETE FROM contract_status_changes;
    DELETE FROM contract_signatures;
    DELETE FROM contract_pendencies;
    DELETE FROM signature_sweeps;
    DELETE FROM contracts;
    DELETE FROM readings;
  `);
});

function soldBy(id, broker, overrides = {}) {
  return sourceContract(id, {
    broker: broker === null ? null : { name: broker },
    ...overrides,
  });
}

async function withWorker(env, run) {
  const worker = await orchestrator.startWorker({ env });

  try {
    return await run(worker);
  } finally {
    await orchestrator.stopWorker(worker);
  }
}

async function read() {
  const { id } = await orchestrator.requestReading();
  return orchestrator.waitForReading(id);
}

// The codes of the contracts the reading holds
async function contractsOf(reading) {
  const { rows } = await database.query({
    text: "SELECT source_code::integer FROM contracts WHERE last_reading_id = $1 ORDER BY source_code;",
    values: [reading.id],
  });
  return rows.map((row) => row.source_code);
}

// Today in Brasília's calendar
function today() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

async function latestAfter(table, moment, wait) {
  return retry(async () => {
    const result = await database.query({
      text: `SELECT id FROM ${table} WHERE created_at > $1 ORDER BY created_at DESC LIMIT 1;`,
      values: [moment],
    });

    if (result.rowCount === 0) {
      throw new Error(`Nothing in ${table} yet`);
    }

    return wait(result.rows[0].id);
  }, orchestrator.waitingFor(30));
}

describe("Worker process", () => {
  describe("With brokers to ignore in SOURCE_IGNORED_BROKERS", () => {
    test("Leaves their contracts out of the reading, however the list writes the name", async () => {
      source.setContracts([
        soldBy(1, "Corretor Teste"),
        // In capitals, with more of the name after it
        soldBy(2, "ANA SOUZA LIMA"),
        // In the middle of the name
        soldBy(3, "Maria Ana  Souza", {
          review: { status: STATUS.pending },
        }),
        // Without the accent of the setting
        soldBy(4, "Erico Vendas"),
        // The two words apart, and one inside another word: other people
        soldBy(5, "Ana Lima Souza"),
        soldBy(6, "Mariana Souza"),
        soldBy(7, null),
      ]);

      const { reading, log } = await withWorker(IGNORED, async (worker) => ({
        reading: await read(),
        log: worker.readOutput(),
      }));

      expect(reading).toMatchObject({
        status: "done",
        contract_count: 4,
        // The contract with a pendência is of an ignored broker: no chat to read
        chat_total: 0,
        totals: [
          {
            city: "Cidade Alfa",
            development: "Residencial Alfa",
            status: "approved",
            count: 4,
          },
        ],
      });
      expect(await contractsOf(reading)).toEqual([1, 5, 6, 7]);

      const { rows } = await database.query(
        "SELECT count(*)::integer AS saved FROM contracts;",
      );
      expect(rows[0].saved).toBe(4);
      // The log counts them, and names nobody
      expect(log).toContain(
        "4 contracts (3 of ignored brokers left out), complete",
      );
      expect(log).not.toContain("Souza");
    });

    test("Takes out of the lists a contract a reading saved before the setting", async () => {
      source.setContracts([
        soldBy(1, "Corretor Teste"),
        soldBy(2, "Ana Souza"),
      ]);

      const before = await withWorker({}, read);
      expect(await contractsOf(before)).toEqual([1, 2]);

      const after = await withWorker(IGNORED, read);
      expect(after.contract_count).toBe(1);
      expect(await contractsOf(after)).toEqual([1]);

      const response = await fetch(
        `${orchestrator.origin}/api/v1/contracts?status=approved&signature=all`,
        await orchestrator.asOperator(),
      );
      expect(response.status).toBe(200);
      expect(
        (await response.json()).contracts.map((item) => item.source_code),
      ).toEqual([1]);
    });

    test("Does not read one of their contracts again", async () => {
      source.setContracts([soldBy(2, "Ana Souza")]);
      await withWorker({}, read);
      source.setContracts([
        soldBy(2, "Ana Souza", { review: { status: STATUS.pending } }),
      ]);

      const refresh = await withWorker(IGNORED, async () => {
        const { id } = await orchestrator.requestContractRefresh(2);
        return orchestrator.waitForContractRefresh(id);
      });

      expect(refresh).toMatchObject({
        status: "failed",
        error: {
          name: "SourceError",
          message:
            "O contrato não apareceu na busca da lista do sistema de origem.",
        },
      });

      const { rows } = await database.query(
        "SELECT status FROM contracts WHERE source_code = 2;",
      );
      expect(rows[0].status).toBe("approved");
    });

    test("A reading of some cities leaves behind their contracts of the other cities", async () => {
      source.setContracts([
        soldBy(101, "Ana Souza"),
        soldBy(102, "Corretor Teste"),
        soldBy(201, "Ana Souza", { city: BETA }),
        soldBy(202, "Corretor Teste", { city: BETA }),
      ]);

      const full = await withWorker({ SOURCE_CITIES: "10,20" }, read);
      expect(await contractsOf(full)).toEqual([101, 102, 201, 202]);

      const moment = new Date();
      const round = await withWorker(
        {
          SOURCE_CITIES: "10,20",
          SOURCE_LAUNCH_DATES: `20:${today()}`,
          ...IGNORED,
        },
        async () => {
          await orchestrator.sendLaunchRoundJob();
          const reading = await latestAfter(
            "readings",
            moment,
            orchestrator.waitForReading,
          );
          // The round sweeps the signatures after the reading: the worker stops with nothing running
          await latestAfter(
            "signature_sweeps",
            moment,
            orchestrator.waitForSignatureSweep,
          );
          return reading;
        },
      );

      expect(round).toMatchObject({
        status: "done",
        only_cities: ["20"],
        contract_count: 2,
      });
      // 202 read now, 102 taken in from the reading before; 101 and 201 stay in that one
      expect(await contractsOf(round)).toEqual([102, 202]);
      expect(await contractsOf(full)).toEqual([101, 201]);
    });
  });
});
