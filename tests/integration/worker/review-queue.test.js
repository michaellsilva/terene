import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import retry from "async-retry";
import database from "#infra/database.js";
import fakeSource from "#tests/fake-source.js";
import orchestrator from "#tests/orchestrator.js";

const { STATUS, sourceContract } = fakeSource;
const BETA = { id: "20", name: "Cidade Beta" };
// The searches of the profile of the tests
const AWAITING = "Waiting for review";
const IN_REVIEW = "In review";
// City 20 only with its development 7
const ENV = {
  SOURCE_CITIES: "10,20:7",
  SOURCE_IGNORED_BROKERS: "Venda Interna",
};

let source;
let worker;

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
  await database.query(
    "TRUNCATE readings, contracts, contract_integrations, contract_status_changes, sheet_syncs, signature_sweeps, contract_signatures, contract_pendencies, contract_refreshes, contract_actions, audit_runs, contract_audits, contract_reviews, bot_reviews, review_feedback, bot_attendances, bot_attendance_steps, review_queue_refreshes;",
  );
});

function inStatus(status, id, overrides = {}) {
  return sourceContract(id, { review: { status }, ...overrides });
}

const awaiting = (id, overrides) =>
  inStatus(STATUS.awaiting, id, { reviewer: null, ...overrides });
const inReview = (id, overrides) => inStatus(STATUS.inReview, id, overrides);
const inBeta = { city: BETA, development: { id: 7, name: "Jardim Beta" } };

// The contracts as a reading sees them; from here on, only what the refresh asks for is counted
async function read(contracts) {
  source.setContracts(contracts);
  const { id } = await orchestrator.requestReading();
  const reading = await orchestrator.waitForReading(id);
  expect(reading.status).toBe("done");
  source.state.requests.length = 0;
  source.state.searches.length = 0;
  source.state.passes = 0;
  return reading;
}

async function refresh(city = null) {
  const { id } = await orchestrator.requestQueueRefresh(city && [city]);
  return orchestrator.waitForQueueRefresh(id);
}

function countRequests() {
  return Object.fromEntries(
    Object.entries(
      Object.groupBy(source.state.requests, (request) => request),
    ).map(([request, all]) => [request, all.length]),
  );
}

async function list(query) {
  const response = await fetch(
    `${orchestrator.origin}/api/v1/contracts?${new URLSearchParams(query)}`,
    await orchestrator.asOperator(),
  );
  expect(response.status).toBe(200);
  return response.json();
}

const codes = (body) => body.contracts.map((contract) => contract.source_code);

// Each contract's status, by its code, and whether it is in the reading
async function saved(reading) {
  const { rows } = await database.query(
    "SELECT source_code, status, last_reading_id FROM contracts ORDER BY source_code;",
  );

  return Object.fromEntries(
    rows.map((row) => [
      row.source_code,
      row.last_reading_id === reading.id ? row.status : null,
    ]),
  );
}

describe("Worker process", () => {
  describe("Reading the review queue again", () => {
    beforeAll(async () => {
      worker = await orchestrator.startWorker({ env: ENV });
    });

    afterAll(async () => {
      await orchestrator.stopWorker(worker);
    });

    test("Asks for one page of each status of a city, and leaves the other contracts as the reading saw them", async () => {
      const reading = await read([
        awaiting(1),
        inReview(2),
        sourceContract(3),
        awaiting(21, inBeta),
      ]);
      // Taken by a reviewer, a new one, one that went from approved to pending, and one in another city
      source.setContracts([
        inReview(1, { reviewer: { name: "Paula Conferente" } }),
        inReview(2),
        inStatus(STATUS.pending, 3),
        awaiting(4),
        inReview(21, inBeta),
      ]);

      const done = await refresh("Cidade Alfa");

      expect(done).toEqual({
        id: done.id,
        status: "done",
        cities: [
          {
            code: "10",
            name: "Cidade Alfa",
            status: "done",
            read_at: expect.any(String),
            awaiting: 1,
            in_review: 2,
            left: 0,
          },
        ],
        error: null,
        created_at: expect.any(String),
        started_at: expect.any(String),
        finished_at: expect.any(String),
      });
      expect(countRequests()).toEqual({
        "POST /sign-in": 1,
        "POST /contracts": 2,
      });
      expect(source.state.searches.toSorted()).toEqual([IN_REVIEW, AWAITING]);
      expect(await saved(reading)).toEqual({
        1: "in_review",
        2: "in_review",
        3: "approved",
        4: "awaiting",
        21: "awaiting",
      });

      const queue = await list({ status: "in_review", city: "Cidade Alfa" });
      expect(codes(queue)).toEqual([1, 2]);
      expect(queue.contracts[0].reviewer).toBe("Paula Conferente");
      expect(queue.latestReading.position_at).toBe(reading.finished_at);
      expect(queue.review_queue).toEqual({
        position_at: done.cities[0].read_at,
        active: null,
      });

      // The status changes say who saw them
      const { rows } = await database.query({
        text: `
          SELECT contracts.source_code::integer AS code, previous_status, change.status, reading_id
          FROM contract_status_changes AS change
          JOIN contracts ON contracts.id = change.contract_id
          WHERE queue_refresh_id = $1
          ORDER BY code;
        `,
        values: [done.id],
      });
      expect(rows).toEqual([
        {
          code: 1,
          previous_status: "awaiting",
          status: "in_review",
          reading_id: null,
        },
        {
          code: 4,
          previous_status: null,
          status: "awaiting",
          reading_id: null,
        },
      ]);
    });

    test("Reads again, by their codes, the contracts that left the queue, without their chats or signatures", async () => {
      const reading = await read([
        awaiting(1),
        inReview(2),
        sourceContract(3),
        sourceContract(4),
        sourceContract(5),
      ]);
      source.setContracts([
        inStatus(STATUS.pending, 1),
        sourceContract(2, {
          review: { status: STATUS.approved, since: "2026-12-05T11:25:34" },
        }),
        sourceContract(3),
        sourceContract(4),
        sourceContract(5),
      ]);

      const done = await refresh("Cidade Alfa");

      expect(done.cities).toEqual([
        expect.objectContaining({ awaiting: 0, in_review: 0, left: 2 }),
      ]);
      expect(source.state.searches.toSorted()).toEqual([
        "1",
        "2",
        IN_REVIEW,
        AWAITING,
      ]);
      expect(countRequests()).toEqual({
        "POST /sign-in": 1,
        "POST /contracts": 4,
      });
      expect(await saved(reading)).toEqual({
        1: "pending",
        2: "approved",
        3: "approved",
        4: "approved",
        5: "approved",
      });
      expect(codes(await list({ status: "in_review" }))).toEqual([]);

      const approved = await list({ status: "approved", signature: "all" });
      expect(
        approved.contracts.find(({ source_code: code }) => code === 2)
          .approved_at,
      ).toBe("2026-12-05T14:25:34.000Z");
    });

    test("Makes one pass over the city's list when more contracts left the queue than it has pages", async () => {
      const ids = [1, 2, 3, 4, 5];
      const reading = await read(ids.map((id) => awaiting(id)));
      source.setContracts(ids.map((id) => sourceContract(id)));

      const done = await refresh("Cidade Alfa");

      expect(done.cities[0]).toMatchObject({ awaiting: 0, left: 5 });
      // The two searches and the three pages of the list, instead of five more searches
      expect(source.state.searches).toHaveLength(2);
      expect(source.state.passes).toBe(1);
      expect(countRequests()["POST /contracts"]).toBe(5);
      expect(await saved(reading)).toEqual(
        Object.fromEntries(ids.map((id) => [id, "approved"])),
      );
    });

    test("Takes out of the lists a contract the source system no longer lists, until a reading sees it", async () => {
      const reading = await read([
        awaiting(1),
        awaiting(2),
        sourceContract(3),
        sourceContract(4),
      ]);
      source.setContracts([awaiting(2), sourceContract(3), sourceContract(4)]);

      const done = await refresh("Cidade Alfa");

      expect(done.cities[0]).toMatchObject({ awaiting: 1, left: 1 });
      expect(await saved(reading)).toEqual({
        1: null,
        2: "awaiting",
        3: "approved",
        4: "approved",
      });
      expect(codes(await list({ status: "awaiting" }))).toEqual([2]);

      const next = await read([awaiting(1), awaiting(2)]);
      expect(await saved(next)).toMatchObject({ 1: "awaiting", 2: "awaiting" });
    });

    test("Sees right a contract that changes hands between the two searches", async () => {
      const others = [sourceContract(3), sourceContract(4), sourceContract(5)];
      const reading = await read([awaiting(1), inReview(2), ...others]);
      // After the first search, whichever it is, contract 1 is taken and contract 2 given back
      let searches = 0;
      source.state.onSearch = () => {
        searches++;

        if (searches === 2) {
          source.setContracts([inReview(1), awaiting(2), ...others]);
        }
      };

      await refresh("Cidade Alfa");

      expect(await saved(reading)).toMatchObject({
        1: "in_review",
        2: "awaiting",
      });
    });

    test("Drops what a reading drops, and what the search finds by another column", async () => {
      await read([
        awaiting(1),
        awaiting(21, inBeta),
        sourceContract(22, inBeta),
      ]);
      source.setContracts([
        awaiting(1),
        // Approved, in a development named with the words of the search
        sourceContract(2, { development: { id: 3, name: `Park ${AWAITING}` } }),
        awaiting(3, { broker: { name: "Venda Interna" } }),
        awaiting(21, inBeta),
        sourceContract(22, inBeta),
        // Another development of a city read by its development 7
        awaiting(23, { city: BETA, development: { id: 8, name: "Outro" } }),
      ]);

      const done = await refresh();

      expect(
        done.cities.map(({ code, awaiting: count }) => [code, count]),
      ).toEqual([
        ["10", 1],
        ["20", 1],
      ]);
      const { rows } = await database.query(
        "SELECT source_code::integer AS code FROM contracts ORDER BY code;",
      );
      expect(rows.map(({ code }) => code)).toEqual([1, 21, 22]);
    });

    test("Leaves alone a contract refreshed on its own while the queue is read", async () => {
      const reading = await read([awaiting(1), awaiting(2)]);
      source.state.onSearch = () =>
        database.query(
          "UPDATE contracts SET status = 'approved', refreshed_at = now() WHERE source_code = 1;",
        );

      expect((await refresh("Cidade Alfa")).status).toBe("done");

      expect(await saved(reading)).toEqual({ 1: "approved", 2: "awaiting" });
    });

    test("Keeps the cities already read when the source system stops answering", async () => {
      const reading = await read([
        awaiting(1),
        sourceContract(2),
        awaiting(21, inBeta),
      ]);
      source.setContracts([
        inReview(1),
        sourceContract(2),
        inReview(21, inBeta),
      ]);
      source.state.onSearch = ({ city }) => {
        if (city === "20") {
          // Every try of the next request, which is still of this city
          source.dropNextRequests(3);
        }
      };

      const failed = await refresh();

      expect(failed).toMatchObject({
        status: "failed",
        error: { message: "O sistema de origem não respondeu." },
        cities: [
          { code: "10", status: "done" },
          { code: "20", status: "reading", read_at: null },
        ],
      });
      expect(await saved(reading)).toEqual({
        1: "in_review",
        2: "approved",
        21: "awaiting",
      });

      // The queue of every city is as old as its oldest one; the one read has its own time
      const every = await list({ status: "in_review" });
      expect(every.review_queue.position_at).toBe(reading.finished_at);
      const alfa = await list({ status: "in_review", city: "Cidade Alfa" });
      expect(alfa.review_queue.position_at).toBe(failed.cities[0].read_at);
    });
  });

  describe("The queue round", () => {
    beforeAll(async () => {
      worker = await orchestrator.startWorker({ env: ENV });
    });

    afterAll(async () => {
      await orchestrator.stopWorker(worker);
    });

    test("Is off unless REVIEW_QUEUE_CRON gives its times, and empty turns it off too", async () => {
      // No variable: the queue is read when someone asks for it, not by the clock
      expect(process.env.REVIEW_QUEUE_CRON).toBeUndefined();
      expect(worker.readOutput()).toContain("[worker] review queue round off");

      const other = await orchestrator.startWorker({
        env: { ...ENV, REVIEW_QUEUE_CRON: "0 4 29 2 *" },
      });
      await orchestrator.stopWorker(other);
      expect(other.readOutput()).toContain(
        "[worker] review queue round at 0 4 29 2 * (America/Sao_Paulo)",
      );

      // The times stay in the queue's own tables: an empty value takes them out
      const emptied = await orchestrator.startWorker({
        env: { ...ENV, REVIEW_QUEUE_CRON: "" },
      });
      await orchestrator.stopWorker(emptied);
      expect(emptied.readOutput()).toContain("[worker] review queue round off");
    });

    test("Reads the queue of every city of SOURCE_CITIES again, and of no other", async () => {
      const reading = await read([
        awaiting(1),
        awaiting(21, inBeta),
        sourceContract(2),
      ]);
      const searched = [];
      source.state.onSearch = ({ city }) => {
        searched.push(city);
      };
      source.setContracts([
        inReview(1),
        awaiting(21, inBeta),
        sourceContract(2),
        awaiting(3),
        // A city the worker does not follow
        awaiting(31, { city: { id: "30", name: "Cidade Gama" } }),
      ]);

      const [, id] = await round(/review queue round: refresh ([0-9a-f-]{36})/);

      expect(await orchestrator.waitForQueueRefresh(id)).toMatchObject({
        status: "done",
        cities: [
          { code: "10", status: "done", awaiting: 1, in_review: 1 },
          { code: "20", status: "done", awaiting: 1, in_review: 0 },
        ],
      });
      expect(await saved(reading)).toEqual({
        1: "in_review",
        2: "approved",
        3: "awaiting",
        21: "awaiting",
      });
      expect(searched).toEqual(["10", "10", "20", "20"]);
    });

    test("Is skipped before the first reading, and while a reading or a refresh is on its way", async () => {
      await round("review queue round skipped: nothing was read yet");

      await read([awaiting(1)]);
      const busy =
        "review queue round skipped: a reading or a refresh is on its way";
      await database.query("INSERT INTO readings (status) VALUES ('running');");
      await round(busy);

      await database.query("DELETE FROM readings WHERE status = 'running';");
      await database.query(
        "INSERT INTO review_queue_refreshes (status, city_codes) VALUES ('running', '{20}');",
      );
      await round(busy);

      const { rows } = await database.query(
        "SELECT status, city_codes FROM review_queue_refreshes;",
      );
      expect(rows).toEqual([{ status: "running", city_codes: ["20"] }]);
      expect(source.state.searches).toEqual([]);
    });

    test.each([
      "2027-01-01",
      // Good Friday, two days before an Easter in March and one in April
      "2027-03-26",
      "2028-04-14",
      "2027-04-21",
      "2027-05-01",
      "2027-09-07",
      "2027-10-12",
      "2027-11-02",
      "2027-11-15",
      "2027-11-20",
      "2026-12-25",
    ])("Is skipped on a national holiday (%s)", async (day) => {
      await read([awaiting(1)]);

      await round("review queue round skipped: it is a national holiday", day);

      expect(source.state.searches).toEqual([]);
    });

    // Sends the round's job and gives what the worker says of it, after what it had said before
    async function round(expected, day) {
      const before = worker.readOutput().length;
      await orchestrator.sendQueueRoundJob(day);

      return retry(() => {
        const said = worker.readOutput().slice(before).match(expected);

        if (!said) {
          throw new Error("The round did not run yet");
        }

        return said;
      }, orchestrator.waitingFor(30));
    }
  });

  describe("Without the search by status in the profile", () => {
    let folder;

    beforeAll(async () => {
      folder = await mkdtemp(join(tmpdir(), "terene-profile-"));
      const profile = JSON.parse(
        await readFile(process.env.SOURCE_PROFILE, "utf8"),
      );
      delete profile.contractList.statusSearch;
      const path = join(folder, "profile.json");
      await writeFile(path, JSON.stringify(profile));
      worker = await orchestrator.startWorker({
        env: { SOURCE_PROFILE: path },
      });
    });

    afterAll(async () => {
      await orchestrator.stopWorker(worker);
      await rm(folder, { recursive: true });
    });

    test("Says what the profile lacks, and changes nothing", async () => {
      const reading = await read([awaiting(1)]);
      source.setContracts([sourceContract(1)]);

      expect(await refresh()).toMatchObject({
        status: "failed",
        error: {
          name: "SourceError",
          message:
            "O perfil do sistema de origem não diz como buscar os contratos de um status.",
          action: expect.stringContaining("contractList.statusSearch."),
        },
      });
      expect(await saved(reading)).toEqual({ 1: "awaiting" });
    });

    test("Skips the queue round, instead of failing every hour", async () => {
      await read([awaiting(1)]);
      const skipped =
        "review queue round skipped: the profile has no contractList.statusSearch";
      await orchestrator.sendQueueRoundJob();
      await retry(() => {
        if (!worker.readOutput().includes(skipped)) {
          throw new Error("The round did not run yet");
        }
      }, orchestrator.waitingFor(30));

      const { rowCount } = await database.query(
        "SELECT 1 FROM review_queue_refreshes;",
      );
      expect(rowCount).toBe(0);
    });
  });

  describe("A refresh that a previous worker left running", () => {
    test("Fails when the worker starts", async () => {
      const { rows } = await database.query(
        "INSERT INTO review_queue_refreshes (status, started_at) VALUES ('running', now()) RETURNING id;",
      );

      await orchestrator.stopWorker(await orchestrator.startWorker());

      expect(await orchestrator.waitForQueueRefresh(rows[0].id)).toMatchObject({
        status: "failed",
        error: {
          name: "InterruptedError",
          message:
            "A atualização da fila parou no meio porque o worker foi desligado ou parado.",
          action: 'Clique em "Atualizar fila" de novo.',
        },
      });
    });
  });
});
