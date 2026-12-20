import database from "#infra/database.js";
import fakeSource from "#tests/fake-source.js";
import orchestrator from "#tests/orchestrator.js";

const { STATUS, sourceContract } = fakeSource;

const WRITES_ON = { SOURCE_WRITES: "on" };
const PAULA = { code: 501, name: "Paula Conferente" };
const RAFAEL = { code: 502, name: "Rafael Conferente" };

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
    "TRUNCATE readings, contracts, contract_integrations, contract_status_changes, sheet_syncs, signature_sweeps, contract_signatures, contract_pendencies, contract_refreshes, contract_actions, contract_distributions, source_attendants, audit_runs, contract_audits, contract_reviews, bot_reviews, review_feedback, bot_attendances, bot_attendance_steps;",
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

async function askDistribution(people) {
  return fetch(
    `${orchestrator.origin}/api/v1/contract-distributions`,
    await orchestrator.asApprover({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ city: "Cidade Alfa", people }),
    }),
  );
}

function awaiting(id, sentAt = "2026-12-01T10:00:00") {
  return sourceContract(id, {
    review: { status: STATUS.awaiting },
    reviewer: null,
    sentAt,
  });
}

function inReviewWith(id, name) {
  return sourceContract(id, {
    review: { status: STATUS.inReview },
    reviewer: { name },
  });
}

// The contracts as a reading sees them, then only what the distribution does is kept
async function read(contracts) {
  source.setContracts(contracts);
  const { id } = await orchestrator.requestReading();
  expect((await orchestrator.waitForReading(id)).status).toBe("done");
  source.state.writes.length = 0;
}

// What the window does when it opens: one contract of the city is read again, which is when the worker
// reads who may receive it, then the screen asks for what it shows
async function open(sourceCode) {
  const { id } = await orchestrator.requestContractRefresh(sourceCode);
  expect((await orchestrator.waitForContractRefresh(id)).status).toBe("done");
  const response = await fetch(
    `${orchestrator.origin}/api/v1/contract-distributions?city=Cidade+Alfa`,
    await orchestrator.asApprover(),
  );
  expect(response.status).toBe(200);
  return response.json();
}

async function distribute(people) {
  const asked = await orchestrator.requestDistribution("Cidade Alfa", people);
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

      const preview = await open(1);

      expect(preview.attendants).toEqual({
        read_at: expect.any(String),
        people: [
          { ...PAULA, online: true, limit: 2, teams: ["Equipe Alfa"], load: 2 },
          // Without a limit of their own, the general one; a person in two teams comes once
          {
            ...RAFAEL,
            online: false,
            limit: 5,
            teams: ["Equipe Alfa", "Equipe Beta"],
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
        inReviewWith(4, RAFAEL.name),
      ]);
      await open(1);

      const { asked, done } = await distribute([PAULA.code, RAFAEL.code]);

      expect(asked).toMatchObject({
        city: "Cidade Alfa",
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
      await open(1);

      const { asked, done } = await distribute([PAULA.code, RAFAEL.code]);

      expect(asked.left).toEqual([3]);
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
      await open(1);
      // Meanwhile someone gives Paula a contract in the source system, which the Terene has not read
      source.setContracts([...contracts, inReviewWith(9, PAULA.name)]);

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
      const preview = await open(1);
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
      await open(1);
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
          ...WRITES_ON,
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

      const preview = await open(1);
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

      const { id } = await orchestrator.requestContractRefresh(1);
      expect((await orchestrator.waitForContractRefresh(id)).status).toBe(
        "done",
      );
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
