import retry from "async-retry";
import database from "#infra/database.js";
import fakeSource from "#tests/fake-source.js";
import orchestrator from "#tests/orchestrator.js";

const {
  REQUEST,
  SIGNATURE,
  STATUS,
  signersOf,
  sourceContract,
  sourceProposal,
} = fakeSource;
const BETA = { id: "20", name: "Cidade Beta" };
const DAY_MS = 24 * 60 * 60 * 1_000;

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
    DELETE FROM contract_status_changes;
    DELETE FROM contract_signatures;
    DELETE FROM contract_pendencies;
    DELETE FROM signature_sweeps;
    DELETE FROM contracts;
    DELETE FROM readings;
  `);
});

// A day of Brasília's calendar, counted from today
function day(offset = 0) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(Date.now() + offset * DAY_MS));
}

async function withWorker(env, run) {
  const worker = await orchestrator.startWorker({
    env: { SOURCE_CITIES: "10,20", ...env },
  });

  try {
    return await run(worker);
  } finally {
    await orchestrator.stopWorker(worker);
  }
}

async function fullReading() {
  return withWorker({}, async () => {
    const { id } = await orchestrator.requestReading();
    return orchestrator.waitForReading(id);
  });
}

async function latestReadingAfter(moment) {
  return retry(async () => {
    const result = await database.query({
      text: "SELECT id FROM readings WHERE created_at > $1 ORDER BY created_at DESC LIMIT 1;",
      values: [moment],
    });

    if (result.rowCount === 0) {
      throw new Error("No reading yet");
    }

    return orchestrator.waitForReading(result.rows[0].id);
  }, orchestrator.waitingFor(30));
}

async function sweepOf(moment) {
  return retry(async () => {
    const result = await database.query({
      text: "SELECT id FROM signature_sweeps WHERE created_at > $1 ORDER BY created_at DESC LIMIT 1;",
      values: [moment],
    });

    if (result.rowCount === 0) {
      throw new Error("No sweep yet");
    }

    return orchestrator.waitForSignatureSweep(result.rows[0].id);
  }, orchestrator.waitingFor(30));
}

async function waitForLog(worker, text) {
  await retry(() => {
    if (!worker.readOutput().includes(text)) {
      throw new Error(`No "${text}" in the worker's log yet`);
    }
  }, orchestrator.waitingFor(15));
}

async function savedContracts() {
  const result = await database.query(`
    SELECT contracts.source_code, contracts.city_code, contracts.status, readings.only_cities
    FROM contracts
    JOIN readings ON readings.id = contracts.last_reading_id
    ORDER BY contracts.source_code;
  `);

  return result.rows.map((row) => ({
    code: Number(row.source_code),
    city: row.city_code,
    status: row.status,
    readingOf: row.only_cities,
  }));
}

describe("Worker process", () => {
  describe("The launch round", () => {
    test("Reads only the city in its launch and keeps the other city as the reading before left it", async () => {
      source.setContracts([
        sourceContract(101),
        sourceContract(102, { review: { status: STATUS.pending } }),
        sourceContract(201, { city: BETA }),
        sourceContract(202, {
          city: BETA,
          review: { status: STATUS.inReview },
        }),
      ]);

      const first = await fullReading();
      expect(first.status).toBe("done");

      // During the day both cities change, and a contract comes into the city of the launch
      source.reset();
      source.setContracts([
        sourceContract(101, { review: { status: STATUS.cancelled } }),
        sourceContract(102, { review: { status: STATUS.pending } }),
        sourceContract(201, { city: BETA }),
        sourceContract(202, {
          city: BETA,
          review: { status: STATUS.approvedWithPending },
        }),
        sourceContract(203, {
          city: BETA,
          review: { status: STATUS.pending },
        }),
      ]);
      source.setProposals([
        sourceProposal(201, [[901, REQUEST.done]], { city: BETA.id }),
        sourceProposal(202, [], { city: BETA.id }),
        sourceProposal(203, [], { city: BETA.id }),
      ]);

      const before = new Date();
      const { round, sweep } = await withWorker(
        { SOURCE_LAUNCH_DATES: `20:${day()}` },
        async () => {
          await orchestrator.sendLaunchRoundJob();
          const round = await latestReadingAfter(before);
          return { round, sweep: await sweepOf(before) };
        },
      );

      expect(round).toMatchObject({
        status: "done",
        only_cities: ["20"],
        contract_count: 5,
        chat_total: 2,
        chat_read: 2,
        unknown_statuses: [],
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
            status: "pending",
            count: 1,
          },
          {
            city: "Cidade Beta",
            development: "Residencial Alfa",
            status: "approved",
            count: 1,
          },
          {
            city: "Cidade Beta",
            development: "Residencial Alfa",
            status: "approved_with_pending",
            count: 1,
          },
          {
            city: "Cidade Beta",
            development: "Residencial Alfa",
            status: "pending",
            count: 1,
          },
        ],
      });
      // Cidade Alfa keeps its counters and the time it was read; Cidade Beta was read now
      expect(round.cities).toEqual([
        {
          ...first.cities[0],
          carried: true,
          read_at: first.finished_at,
        },
        {
          code: "20",
          developments: [],
          launch_date: day(),
          name: "Cidade Beta",
          status: "done",
          passes: 2,
          contract_count: 3,
          chat_total: 2,
          chat_read: 2,
          chat_failed: 0,
          unknown_statuses: [],
        },
      ]);
      expect(await savedContracts()).toEqual([
        // As the reading before saw them: the round did not read Cidade Alfa
        { code: 101, city: "10", status: "approved", readingOf: ["20"] },
        { code: 102, city: "10", status: "pending", readingOf: ["20"] },
        { code: 201, city: "20", status: "approved", readingOf: ["20"] },
        {
          code: 202,
          city: "20",
          status: "approved_with_pending",
          readingOf: ["20"],
        },
        { code: 203, city: "20", status: "pending", readingOf: ["20"] },
      ]);

      // Only Cidade Beta was asked for: its list, the chats of its contracts with a pendência and its
      // signatures
      // (two pages of the list, two passes)
      expect(source.state.listBodies.map((body) => body.city)).toEqual(
        Array(4).fill("20"),
      );
      expect(source.state.chatRequests).toEqual([202, 203]);
      expect(sweep).toMatchObject({
        status: "done",
        only_cities: ["20"],
        reading_id: round.id,
        contract_count: 3,
        cities: [{ code: "20" }],
      });
      expect(new Set(source.state.signatureCities)).toEqual(new Set(["20"]));

      const signatures = await database.query(`
        SELECT contracts.source_code, contract_signatures.state
        FROM contract_signatures JOIN contracts ON contracts.id = contract_signatures.contract_id
        ORDER BY contracts.source_code;
      `);
      expect(
        signatures.rows.map((row) => [Number(row.source_code), row.state]),
      ).toEqual([
        [201, "signed"],
        [202, "not_sent"],
        [203, "not_sent"],
      ]);
    });

    test("Reads the chat and the signatures of the contracts on their way, then keeps the bot's opinions", async () => {
      source.setContracts([
        sourceContract(111, { review: { status: STATUS.inReview } }),
        sourceContract(211, {
          city: BETA,
          review: { status: STATUS.inReview },
        }),
        sourceContract(212, {
          city: BETA,
          review: { status: STATUS.awaiting },
          reviewer: null,
        }),
      ]);
      source.setProposals([
        sourceProposal(111, [[911, REQUEST.open]]),
        sourceProposal(211, [[921, REQUEST.open]], { city: BETA.id }),
        sourceProposal(212, [], { city: BETA.id }),
      ]);
      source.setSignatures(
        921,
        signersOf({ broker: SIGNATURE.signed, buyer: SIGNATURE.waiting }),
      );

      const first = await fullReading();
      expect(first.status).toBe("done");
      source.state.chatRequests.length = 0;

      const before = new Date();
      const { round, worker } = await withWorker(
        { SOURCE_LAUNCH_DATES: `20:${day()}` },
        async (worker) => {
          await orchestrator.sendLaunchRoundJob();
          const round = await latestReadingAfter(before);
          await sweepOf(before);
          await waitForLog(worker, "[worker] review opinions:");
          return { round, worker };
        },
      );

      // The chats of the contracts on their way of the city in its launch only
      expect(round).toMatchObject({ chat_total: 2, chat_read: 2 });
      expect([...source.state.chatRequests].sort()).toEqual([211, 212]);
      expect(worker.readOutput()).not.toContain("review opinions were not");

      const kept = await database.query(`
        SELECT contracts.source_code, contract_signatures.state AS signature,
          contract_reviews.verdict IS NOT NULL AS has_opinion
        FROM contracts
        LEFT JOIN contract_signatures ON contract_signatures.contract_id = contracts.id
        LEFT JOIN contract_reviews ON contract_reviews.contract_id = contracts.id
        ORDER BY contracts.source_code;
      `);
      expect(
        kept.rows.map((row) => ({
          code: Number(row.source_code),
          signature: row.signature,
          hasOpinion: row.has_opinion,
        })),
      ).toEqual([
        // As the reading before left it: a reading asked for on the screen does not look at it
        { code: 111, signature: null, hasOpinion: true },
        { code: 211, signature: "missing_buyer", hasOpinion: true },
        { code: 212, signature: "not_sent", hasOpinion: true },
      ]);
    });

    test("Keeps the time a city was read through rounds that do not read it", async () => {
      source.setContracts([
        sourceContract(101),
        sourceContract(201, { city: BETA }),
      ]);

      const first = await fullReading();
      const env = { SOURCE_LAUNCH_DATES: `20:${day()}` };
      const rounds = [];

      for (let index = 0; index < 2; index++) {
        const before = new Date();
        rounds.push(
          await withWorker(env, async () => {
            await orchestrator.sendLaunchRoundJob();
            const round = await latestReadingAfter(before);
            await sweepOf(before);
            return round;
          }),
        );
      }

      expect(rounds.map((round) => round.status)).toEqual(["done", "done"]);
      expect(rounds[1].cities[0]).toMatchObject({
        code: "10",
        carried: true,
        read_at: first.finished_at,
      });
      expect(rounds[1].contract_count).toBe(2);
      expect((await savedContracts()).map(({ code }) => code)).toEqual([
        101, 201,
      ]);
    });

    test("Counts the days of a launch in Brasília, from the launch day", async () => {
      source.setContracts([
        sourceContract(101),
        sourceContract(201, { city: BETA }),
      ]);
      await fullReading();

      // The eighth day of Cidade Alfa's launch, and the day after the eighth of Cidade Beta's
      const before = new Date();
      const round = await withWorker(
        { SOURCE_LAUNCH_DATES: `10:${day(-7)},20:${day(-8)}` },
        async () => {
          await orchestrator.sendLaunchRoundJob();
          const read = await latestReadingAfter(before);
          await sweepOf(before);
          return read;
        },
      );

      expect(round.only_cities).toEqual(["10"]);

      // With LAUNCH_ROUND_DAYS, a shorter launch
      await withWorker(
        { SOURCE_LAUNCH_DATES: `10:${day(-2)}`, LAUNCH_ROUND_DAYS: "2" },
        async (worker) => {
          await orchestrator.sendLaunchRoundJob();
          await waitForLog(
            worker,
            "[worker] launch round skipped: no city in its launch",
          );
        },
      );
    });

    test("Reads only the cities of LAUNCH_ROUND_CITIES among the ones in their launch", async () => {
      source.setContracts([
        sourceContract(101),
        sourceContract(201, { city: BETA }),
      ]);
      await fullReading();

      const before = new Date();
      const round = await withWorker(
        {
          SOURCE_LAUNCH_DATES: `10:${day(-3)},20:${day()}`,
          LAUNCH_ROUND_CITIES: " 20 ",
        },
        async () => {
          await orchestrator.sendLaunchRoundJob();
          const read = await latestReadingAfter(before);
          await sweepOf(before);
          return read;
        },
      );

      expect(round.only_cities).toEqual(["20"]);

      // A city out of its launch is not read, even when it is in LAUNCH_ROUND_CITIES
      await withWorker(
        { SOURCE_LAUNCH_DATES: `10:${day(-3)}`, LAUNCH_ROUND_CITIES: "20" },
        async (worker) => {
          await orchestrator.sendLaunchRoundJob();
          await waitForLog(
            worker,
            "[worker] launch round skipped: no city in its launch",
          );
        },
      );
    });

    test("Is skipped with no city in its launch", async () => {
      await withWorker(
        { SOURCE_LAUNCH_DATES: `20:${day(1)}` },
        async (worker) => {
          await orchestrator.sendLaunchRoundJob();
          await waitForLog(
            worker,
            "[worker] launch round skipped: no city in its launch",
          );
        },
      );

      const readings = await database.query("SELECT id FROM readings;");
      expect(readings.rowCount).toBe(0);
      expect(source.state.signIns).toBe(0);
    });

    test("Is skipped while a reading or a sweep is on its way", async () => {
      // On their way and never picked up: no job in the queue
      await database.query("INSERT INTO readings (status) VALUES ('queued');");

      await withWorker(
        { SOURCE_LAUNCH_DATES: `20:${day()}` },
        async (worker) => {
          await orchestrator.sendLaunchRoundJob();
          await waitForLog(
            worker,
            "[worker] launch round skipped: a reading or a sweep is on its way (cities 20)",
          );
        },
      );

      await database.query("DELETE FROM readings;");
      await database.query(
        "INSERT INTO signature_sweeps (status) VALUES ('queued');",
      );

      await withWorker(
        { SOURCE_LAUNCH_DATES: `20:${day()}` },
        async (worker) => {
          await orchestrator.sendLaunchRoundJob();
          await waitForLog(
            worker,
            "[worker] launch round skipped: a reading or a sweep is on its way (cities 20)",
          );
        },
      );

      const readings = await database.query("SELECT id FROM readings;");
      expect(readings.rowCount).toBe(0);
    });

    test("Says in the worker's log when it runs", async () => {
      await withWorker({ LAUNCH_ROUND_CRON: "*/30 7-21 * * *" }, (worker) => {
        expect(worker.readOutput()).toContain(
          "[worker] launch round at */30 7-21 * * * (America/Sao_Paulo)",
        );
      });

      await withWorker({}, (worker) => {
        expect(worker.readOutput()).toContain("[worker] launch round off");
      });
    });
  });
});
