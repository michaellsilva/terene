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
      source.setReviewLimits({ general: 1 });
      await read([awaiting(1), awaiting(2), awaiting(3)]);
      await open(1);

      const { asked, done } = await distribute([PAULA.code, RAFAEL.code]);

      expect(asked.left).toEqual([3]);
      expect(done.counts).toMatchObject({ total: 2, done: 2 });
      // With nothing else to tell them apart, who is online first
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
      const response = await fetch(
        `${orchestrator.origin}/api/v1/contract-distributions`,
        await orchestrator.asApprover({
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            city: "Cidade Alfa",
            people: [PAULA.code, RAFAEL.code],
          }),
        }),
      );
      expect(response.status).toBe(400);
      expect((await response.json()).message).toBe(
        "Ninguém entre os escolhidos tem vaga: todos estão no limite de contratos em conferência.",
      );
    });

    test("Goes on with the others when the source refuses one, past the limit it counts itself", async () => {
      const contracts = [awaiting(1), awaiting(2), awaiting(3), awaiting(4)];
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
