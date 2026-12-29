import database from "#infra/database.js";
import fakeSource from "#tests/fake-source.js";
import orchestrator from "#tests/orchestrator.js";

const { STATUS, sourceContract } = fakeSource;

const WRITES_ON = { SOURCE_WRITES: "on" };
// A distribution runs without the menu's switch; a contract directed by name from the menu takes it
const MENU_ON = { ...WRITES_ON, SOURCE_MENU_WRITES: "on" };
const PAULA = { code: 501, name: "Paula Conferente" };
const RAFAEL = { code: 502, name: "Rafael Conferente" };
const BETA = { id: "20", name: "Cidade Beta" };
const GAMA = { id: "30", name: "Cidade Gama" };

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
    "TRUNCATE readings, contracts, contract_integrations, contract_status_changes, sheet_syncs, signature_sweeps, contract_signatures, contract_pendencies, contract_refreshes, contract_actions, contract_distributions, source_attendants, attendants_not_reviewing, review_queue_refreshes, audit_runs, contract_audits, contract_reviews, bot_reviews, review_feedback, bot_attendances, bot_attendance_steps;",
  );
});

// Who the source lists for a contract of the city: the two attendants, online unless the test says not.
// Left alone, the fake source lists Paula online and Rafael offline.
function listAttendants({ rafaelOnline = true } = {}) {
  source.setAttendants([
    fakeSource.attendant(PAULA.code, PAULA.name, { online: true }),
    fakeSource.attendant(RAFAEL.code, RAFAEL.name, { online: rafaelOnline }),
  ]);
}

async function askDistribution(people, cities = ["Cidade Alfa"]) {
  return fetch(
    `${orchestrator.origin}/api/v1/contract-distributions`,
    await orchestrator.asApprover({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cities, people }),
    }),
  );
}

function awaiting(id, sentAt = "2026-12-01T10:00:00", overrides = {}) {
  return sourceContract(id, {
    review: { status: STATUS.awaiting },
    reviewer: null,
    sentAt,
    ...overrides,
  });
}

// With a name alone, a contract the source gives without its attendant's code
function inReviewWith(id, person, overrides = {}) {
  return sourceContract(id, {
    review: { status: STATUS.inReview },
    reviewer:
      typeof person === "string"
        ? { name: person }
        : { id: person.code, name: person.name },
    ...overrides,
  });
}

// The contracts as a reading sees them, then only what the distribution does is kept
async function read(contracts) {
  source.setContracts(contracts);
  const { id } = await orchestrator.requestReading();
  expect((await orchestrator.waitForReading(id)).status).toBe("done");
  source.state.writes.length = 0;
}

// What the window does when it opens: the worker reads the queue again, who may receive the contracts and
// what each one has in review, then the screen asks for what it shows
async function open(cities = ["Cidade Alfa"]) {
  // As if it had been opened a while after the last time
  await database.query(
    "UPDATE review_queue_refreshes SET finished_at = finished_at - interval '5 minutes';",
  );
  const { id } = await orchestrator.requestQueueRefresh(cities, {
    forDistribution: true,
  });
  const refresh = await orchestrator.waitForQueueRefresh(id);
  expect(refresh.status).toBe("done");
  const query = new URLSearchParams(
    (cities ?? []).map((city) => ["city", city]),
  );
  const response = await fetch(
    `${orchestrator.origin}/api/v1/contract-distributions?${query}`,
    await orchestrator.asApprover(),
  );
  expect(response.status).toBe(200);
  return { ...(await response.json()), refresh };
}

async function distribute(people, cities = ["Cidade Alfa"]) {
  const asked = await orchestrator.requestDistribution(cities, people);
  return { asked, done: await orchestrator.waitForDistribution(asked.id) };
}

function assigned(sale, person) {
  return { kind: "assign", sale, take: true, user: person.code };
}

async function savedContracts() {
  const { rows } = await database.query(
    "SELECT source_code::integer AS code, status, reviewer FROM contracts ORDER BY source_code;",
  );
  return rows;
}

describe("Worker process", () => {
  describe("Handing out the contracts awaiting review of a city", () => {
    beforeAll(async () => {
      worker = await orchestrator.startWorker({ env: WRITES_ON });
    });

    afterAll(async () => {
      await orchestrator.stopWorker(worker);
    });

    test("Reads each person's limit and teams with who may receive a contract, and nothing else of them", async () => {
      source.setReviewLimits({
        general: 5,
        own: { [PAULA.code]: 2 },
        teams: {
          [PAULA.code]: ["Equipe Alfa"],
          [RAFAEL.code]: ["Equipe Beta", "Equipe Alfa"],
        },
      });
      await read([
        awaiting(1),
        inReviewWith(2, "Paula Conferente"),
        // The list of contracts writes the name its own way
        inReviewWith(3, "PAULA CONFERENTE"),
      ]);

      const preview = await open();

      expect(preview.attendants).toEqual({
        read_at: expect.any(String),
        people: [
          {
            ...PAULA,
            online: true,
            reviewing: true,
            limit: 2,
            teams: ["Equipe Alfa"],
            cities: ["Cidade Alfa"],
            load: 2,
          },
          // Without a limit of their own, the general one; a person in two teams comes once
          {
            ...RAFAEL,
            online: false,
            reviewing: true,
            limit: 5,
            teams: ["Equipe Alfa", "Equipe Beta"],
            cities: ["Cidade Alfa"],
            load: 0,
          },
        ],
      });
      expect(source.state.attendantReads).toEqual([1]);
      expect(source.state.limitReads).toBe(1);

      // The source sends each person's whole record: only the code, the limit and the teams are kept
      const { rows } = await database.query(
        "SELECT * FROM source_attendants ORDER BY code;",
      );
      expect(rows.map((row) => Object.keys(row).sort())).toEqual(
        Array(2).fill([
          "city_code",
          "code",
          "distributable",
          "name",
          "online",
          "read_at",
          "review_limit",
          "teams",
        ]),
      );
      for (const kept of [JSON.stringify(rows), JSON.stringify(preview)]) {
        expect(kept).not.toContain("example.com");
        expect(kept).not.toContain("00000000000");
        expect(kept).not.toContain("0123456789abcdef");
      }
    });

    test("Gives each contract with one write, the oldest first, to whoever has the fewest in review", async () => {
      listAttendants();
      source.setReviewLimits({ general: 3 });
      await read([
        awaiting(1, "2026-12-03T10:00:00"),
        awaiting(2, "2026-12-01T10:00:00"),
        awaiting(3, "2026-12-02T10:00:00"),
        inReviewWith(4, RAFAEL),
      ]);
      await open();

      const { asked, done } = await distribute([PAULA.code, RAFAEL.code]);

      expect(asked).toMatchObject({
        cities: ["Cidade Alfa"],
        status: "running",
        counts: { total: 3 },
        left: [],
        skipped: [],
      });
      // Paula starts with none and Rafael with one
      expect(done).toMatchObject({
        status: "done",
        counts: {
          total: 3,
          queued: 0,
          running: 0,
          done: 3,
          refused: 0,
          failed: 0,
        },
        actions: [
          {
            source_code: 2,
            assignee_name: PAULA.name,
            status: "done",
            result: "assigned",
            error: null,
          },
          { source_code: 3, assignee_name: RAFAEL.name, status: "done" },
          { source_code: 1, assignee_name: PAULA.name, status: "done" },
        ],
      });
      // One at a time, in the order of the split
      expect(source.state.writes).toEqual([
        assigned(2, PAULA),
        assigned(3, RAFAEL),
        assigned(1, PAULA),
      ]);
      expect(await savedContracts()).toEqual([
        { code: 1, status: "in_review", reviewer: PAULA.name },
        { code: 2, status: "in_review", reviewer: PAULA.name },
        { code: 3, status: "in_review", reviewer: RAFAEL.name },
        { code: 4, status: "in_review", reviewer: RAFAEL.name },
      ]);
      // The list of who may receive is read again before each write; the limits, only when the window opens
      expect(source.state.attendantReads).toEqual([1, 2, 3, 1]);
      expect(source.state.limitReads).toBe(1);
    });

    test("Stops at each one's limit and leaves the rest awaiting review", async () => {
      listAttendants();
      source.setReviewLimits({ general: 1 });
      await read([awaiting(1), awaiting(2), awaiting(3)]);
      await open();

      const { asked, done } = await distribute([PAULA.code, RAFAEL.code]);

      expect(asked.left).toEqual([{ source_code: 3, reason: "no_room" }]);
      expect(done.counts).toMatchObject({ total: 2, done: 2 });
      // With nothing else to tell them apart, by name
      expect(source.state.writes).toEqual([
        assigned(1, PAULA),
        assigned(2, RAFAEL),
      ]);
      expect((await savedContracts()).at(-1)).toEqual({
        code: 3,
        status: "awaiting",
        reviewer: null,
      });

      // Now nobody has room
      const response = await askDistribution([PAULA.code, RAFAEL.code]);
      expect(response.status).toBe(400);
      expect((await response.json()).message).toBe(
        "Ninguém entre os escolhidos tem vaga: todos estão no limite de contratos em conferência.",
      );
    });

    test("Goes on with the others when the source refuses one, past the limit it counts itself", async () => {
      const contracts = [awaiting(1), awaiting(2), awaiting(3), awaiting(4)];
      listAttendants();
      source.setReviewLimits({ general: 2 });
      await read(contracts);
      await open();
      // Meanwhile someone gives Paula a contract in the source system, which the Terene has not read
      source.setContracts([...contracts, inReviewWith(9, PAULA)]);

      const { done } = await distribute([PAULA.code, RAFAEL.code]);

      expect(done).toMatchObject({
        status: "done",
        counts: { total: 4, done: 3, refused: 0, failed: 1 },
        actions: [
          { source_code: 1, assignee_name: PAULA.name, status: "done" },
          { source_code: 2, assignee_name: RAFAEL.name, status: "done" },
          {
            source_code: 3,
            assignee_name: PAULA.name,
            status: "failed",
            error: {
              name: "SourceError",
              message:
                "O sistema de origem não direcionou o atendimento: O usuário já atingiu o máximo de conferências simultâneas.",
            },
          },
          { source_code: 4, assignee_name: RAFAEL.name, status: "done" },
        ],
      });
      // Each contract was written once, the refused one too
      expect(source.state.writes).toEqual([
        assigned(1, PAULA),
        assigned(2, RAFAEL),
        assigned(3, PAULA),
        assigned(4, RAFAEL),
      ]);
      expect(await savedContracts()).toEqual([
        { code: 1, status: "in_review", reviewer: PAULA.name },
        { code: 2, status: "in_review", reviewer: RAFAEL.name },
        { code: 3, status: "awaiting", reviewer: null },
        { code: 4, status: "in_review", reviewer: RAFAEL.name },
      ]);
    });
  });

  describe("With contracts of several cities", () => {
    beforeAll(async () => {
      worker = await orchestrator.startWorker({
        env: { ...WRITES_ON, SOURCE_CITIES: "10,20,30" },
      });
    });

    afterAll(async () => {
      await orchestrator.stopWorker(worker);
    });

    test("Counts what each one has in review in every city as it is now, and shares their room among the cities", async () => {
      const person = ({ code, name }) =>
        fakeSource.attendant(code, name, { online: true });
      source.setAttendants([person(PAULA), person(RAFAEL)]);
      source.setAttendants([person(PAULA)], { city: BETA.id });
      source.setReviewLimits({ general: 3 });
      const queued = [
        awaiting(1, "2026-12-03T10:00:00"),
        awaiting(21, "2026-12-01T10:00:00", { city: BETA }),
        awaiting(22, "2026-12-02T10:00:00", { city: BETA }),
      ];
      await read([...queued, inReviewWith(31, PAULA, { city: GAMA })]);
      // Since the reading, in the city left out of the distribution: one was approved, two were taken
      source.setContracts([
        ...queued,
        sourceContract(31, { city: GAMA }),
        inReviewWith(32, PAULA, { city: GAMA }),
        inReviewWith(33, PAULA, { city: GAMA }),
        awaiting(34, "2026-11-30T10:00:00", { city: GAMA }),
      ]);
      source.state.searches.length = 0;

      const cities = ["Cidade Alfa", "Cidade Beta"];
      const preview = await open(cities);

      const read_at = expect.any(String);
      expect(preview.refresh.cities).toEqual([
        {
          code: "10",
          name: "Cidade Alfa",
          status: "done",
          read_at,
          awaiting: 1,
          in_review: 0,
          left: 0,
        },
        {
          code: "20",
          name: "Cidade Beta",
          status: "done",
          read_at,
          awaiting: 2,
          in_review: 0,
          left: 0,
        },
        // Only what counts against the limits
        {
          code: "30",
          name: "Cidade Gama",
          status: "done",
          read_at,
          awaiting: null,
          in_review: 2,
          left: 1,
        },
      ]);
      // The two searches of each city chosen; of the other one, the contracts in review and the one that
      // is no longer
      expect(source.state.searches).toEqual([
        "In review",
        "Waiting for review",
        "In review",
        "Waiting for review",
        "In review",
        "31",
      ]);
      expect(source.state.attendantReads).toEqual([1, 21]);
      expect(source.state.limitReads).toBe(1);
      expect(
        preview.attendants.people.map((item) => [
          item.name,
          item.load,
          item.cities,
        ]),
      ).toEqual([
        [PAULA.name, 2, cities],
        [RAFAEL.name, 0, ["Cidade Alfa"]],
      ]);

      const { asked, done } = await distribute(
        [PAULA.code, RAFAEL.code],
        cities,
      );

      // Paula has room for one, and only she receives from Cidade Beta
      expect(asked).toMatchObject({
        cities,
        left: [{ source_code: 22, reason: "no_room" }],
      });
      expect(done).toMatchObject({
        status: "done",
        counts: { total: 2, done: 2 },
      });
      expect(source.state.writes).toEqual([
        assigned(21, PAULA),
        assigned(1, RAFAEL),
      ]);
    });

    test("Reads the lists once for two windows opened one after the other", async () => {
      await read([awaiting(1), awaiting(21, undefined, { city: BETA })]);
      await open(null);
      const reads = source.state.requests.length;

      const again = await fetch(
        `${orchestrator.origin}/api/v1/review-queue-refreshes`,
        await orchestrator.asDistributor({
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ for_distribution: true }),
        }),
      );

      expect(again.status).toBe(200);
      expect((await again.json()).status).toBe("done");
      expect(source.state.requests).toHaveLength(reads);
    });
  });

  describe("With two accounts of the same name, and contracts that come back", () => {
    beforeAll(async () => {
      worker = await orchestrator.startWorker({ env: WRITES_ON });
    });

    afterAll(async () => {
      await orchestrator.stopWorker(worker);
    });

    test("Counts each account's contracts by its code", async () => {
      const homonym = { code: 509, name: PAULA.name };
      source.setAttendants(
        [PAULA, homonym].map(({ code, name }) =>
          fakeSource.attendant(code, name, { online: true }),
        ),
      );
      source.setReviewLimits({ general: 1 });
      await read([awaiting(1), awaiting(2), inReviewWith(3, homonym)]);

      const preview = await open();
      expect(
        preview.attendants.people.map(({ code, load }) => [code, load]),
      ).toEqual([
        [PAULA.code, 0],
        [homonym.code, 1],
      ]);

      const { asked, done } = await distribute([PAULA.code, homonym.code]);

      expect(asked.left).toEqual([{ source_code: 2, reason: "no_room" }]);
      expect(done.counts).toMatchObject({ total: 1, done: 1 });
      expect(source.state.writes).toEqual([assigned(1, PAULA)]);
    });

    test("Gives a contract that came back to the queue to someone else, and says who had it", async () => {
      listAttendants();
      await read([awaiting(1)]);
      await open();
      const { asked } = await distribute([PAULA.code]);
      expect(source.state.writes).toEqual([assigned(1, PAULA)]);

      // She gives it back in the source system, and the queue is read when the distribution ends
      source.setContracts([awaiting(1)]);
      const { id } = await orchestrator.requestQueueRefresh(["Cidade Alfa"]);
      expect((await orchestrator.waitForQueueRefresh(id)).status).toBe("done");
      expect(
        (await orchestrator.waitForDistribution(asked.id)).actions,
      ).toEqual([
        expect.objectContaining({
          source_code: 1,
          assignee_name: PAULA.name,
          status: "done",
          returned: true,
        }),
      ]);

      const preview = await open();
      expect(preview.contracts).toEqual([
        expect.objectContaining({ source_code: 1, returned_from: PAULA }),
      ]);
      const response = await askDistribution([PAULA.code]);
      expect(response.status).toBe(400);

      await distribute([PAULA.code, RAFAEL.code]);
      expect(source.state.writes).toEqual([
        assigned(1, PAULA),
        assigned(1, RAFAEL),
      ]);
      // With someone again, it came back from nobody
      const { rows } = await database.query(
        "SELECT reviewer, reviewer_code::integer, returned_from, returned_from_code FROM contracts;",
      );
      expect(rows).toEqual([
        {
          reviewer: RAFAEL.name,
          reviewer_code: RAFAEL.code,
          returned_from: null,
          returned_from_code: null,
        },
      ]);
    });
  });

  describe("With someone marked as not reviewing after the split", () => {
    afterAll(async () => {
      await orchestrator.stopWorker(worker);
    });

    test("Refuses the contracts that were theirs, writing nothing, and gives the others", async () => {
      worker = await orchestrator.startWorker({ env: WRITES_ON });
      listAttendants();
      await read([awaiting(1), awaiting(2)]);
      await open();
      await orchestrator.stopWorker(worker);

      const asked = await orchestrator.requestDistribution(
        ["Cidade Alfa"],
        [PAULA.code, RAFAEL.code],
      );
      const marked = await fetch(
        `${orchestrator.origin}/api/v1/attendants/${RAFAEL.code}`,
        await orchestrator.asAdministrator({
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ reviewing: false }),
        }),
      );
      expect(marked.status).toBe(200);

      worker = await orchestrator.startWorker({ env: MENU_ON });
      const done = await orchestrator.waitForDistribution(asked.id);

      expect(done).toMatchObject({
        counts: { total: 2, done: 1, refused: 1, failed: 0 },
        actions: [
          { source_code: 1, assignee_name: PAULA.name, status: "done" },
          {
            source_code: 2,
            assignee_name: RAFAEL.name,
            status: "refused",
            error: {
              message:
                "O assistente escolhido foi marcado como quem não está conferindo.",
            },
          },
        ],
      });
      expect(source.state.writes).toEqual([assigned(1, PAULA)]);

      // One may still be directed to him by name
      const { id } = await orchestrator.requestContractAction(
        2,
        "assign",
        "awaiting",
        { assignee: RAFAEL.code },
      );
      expect((await orchestrator.waitForContractAction(id)).status).toBe(
        "done",
      );
    });
  });

  describe("Only to who is online", () => {
    beforeAll(async () => {
      worker = await orchestrator.startWorker({ env: WRITES_ON });
    });

    afterAll(async () => {
      await orchestrator.stopWorker(worker);
    });

    test("Refuses a split with someone offline, and the contracts of whoever goes offline before their turn", async () => {
      source.setReviewLimits({ general: 3 });
      await read([awaiting(1), awaiting(2), awaiting(3)]);

      // Rafael is offline when the window opens
      const preview = await open();
      expect(
        preview.attendants.people.map(({ name, online }) => [name, online]),
      ).toEqual([
        [PAULA.name, true],
        [RAFAEL.name, false],
      ]);

      const response = await askDistribution([PAULA.code, RAFAEL.code]);
      expect(response.status).toBe(400);
      expect((await response.json()).message).toBe(
        "Alguém entre os escolhidos não está online, e a distribuição só manda contrato para quem está online.",
      );
      expect(source.state.writes).toEqual([]);

      // He comes online and the window, opened again, counts on him; then he leaves before his turn
      listAttendants();
      await open();
      listAttendants({ rafaelOnline: false });

      const { done } = await distribute([PAULA.code, RAFAEL.code]);

      expect(done).toMatchObject({
        status: "done",
        counts: { total: 3, done: 2, refused: 1, failed: 0 },
        actions: [
          { source_code: 1, assignee_name: PAULA.name, status: "done" },
          {
            source_code: 2,
            assignee_name: RAFAEL.name,
            status: "refused",
            result: null,
            error: {
              message:
                "O assistente escolhido não está online agora, e a distribuição só manda contrato para quem está online.",
            },
          },
          { source_code: 3, assignee_name: PAULA.name, status: "done" },
        ],
      });
      // Nothing was written for the contract that was his
      expect(source.state.writes).toEqual([
        assigned(1, PAULA),
        assigned(3, PAULA),
      ]);
      expect(await savedContracts()).toEqual([
        { code: 1, status: "in_review", reviewer: PAULA.name },
        { code: 2, status: "awaiting", reviewer: null },
        { code: 3, status: "in_review", reviewer: PAULA.name },
      ]);
    });
  });

  describe("With someone in SOURCE_DISTRIBUTION_EXCLUDED", () => {
    beforeAll(async () => {
      // However the setting writes the name
      worker = await orchestrator.startWorker({
        env: {
          ...MENU_ON,
          SOURCE_DISTRIBUTION_EXCLUDED: " rafael  CONFERENTE ; Ninguém",
        },
      });
    });

    afterAll(async () => {
      await orchestrator.stopWorker(worker);
    });

    test("A distribution never gives them a contract, and one may still be directed to them by name", async () => {
      listAttendants();
      await read([awaiting(1), awaiting(2)]);

      const preview = await open();
      expect(preview.attendants.people.map(({ name }) => name)).toEqual([
        PAULA.name,
      ]);

      const response = await askDistribution([PAULA.code, RAFAEL.code]);
      expect(response.status).toBe(400);
      expect((await response.json()).message).toBe(
        "Alguém entre os escolhidos não está na lista do grupo de conferência da cidade.",
      );

      // The menu of a contract still offers him, and the contract goes to him
      const menu = await fetch(
        `${orchestrator.origin}/api/v1/contract-actions?source_code=2`,
        await orchestrator.asApprover(),
      );
      expect(
        (await menu.json()).attendants.people.map(({ name }) => name),
      ).toEqual([PAULA.name, RAFAEL.name]);

      const { id } = await orchestrator.requestContractAction(
        2,
        "assign",
        "awaiting",
        { assignee: RAFAEL.code },
      );
      expect(await orchestrator.waitForContractAction(id)).toMatchObject({
        status: "done",
        result: "assigned",
      });

      const { done } = await distribute([PAULA.code]);

      expect(done.counts).toMatchObject({ total: 1, done: 1 });
      expect(source.state.writes).toEqual([
        assigned(2, RAFAEL),
        assigned(1, PAULA),
      ]);
    });
  });

  describe("With the writes off, as in production", () => {
    beforeAll(async () => {
      worker = await orchestrator.startWorker();
    });

    afterAll(async () => {
      await orchestrator.stopWorker(worker);
    });

    test("Reads nobody's limit and refuses every contract of a distribution, writing nothing", async () => {
      await read([awaiting(1), awaiting(2)]);

      // The window has the queue read, and nothing of who may receive
      expect((await open()).attendants).toBeNull();
      expect(source.state.attendantReads).toEqual([]);
      expect(source.state.limitReads).toBe(0);

      // The list a worker with the writes on left behind
      await database.query({
        text: "INSERT INTO source_attendants (city_code, code, name, online) VALUES ('10', $1, $2, true);",
        values: [PAULA.code, PAULA.name],
      });
      source.state.signIns = 0;

      const { done } = await distribute([PAULA.code]);

      expect(done).toMatchObject({
        status: "done",
        counts: { total: 2, done: 0, refused: 2, failed: 0 },
      });
      for (const action of done.actions) {
        expect(action).toMatchObject({
          status: "refused",
          result: null,
          error: {
            name: "RefusedError",
            message:
              "A escrita no sistema de origem está desligada neste worker. Nada foi mudado.",
          },
        });
      }

      expect(source.state.writes).toEqual([]);
      expect(source.state.attendantReads).toEqual([]);
      expect(source.state.signIns).toBe(0);
    });
  });
});
