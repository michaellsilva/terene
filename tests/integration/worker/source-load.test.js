import database from "#infra/database.js";
import fakeSource from "#tests/fake-source.js";
import orchestrator from "#tests/orchestrator.js";

const {
  STATUS,
  REQUEST,
  SIGNATURE,
  sourceContract,
  sourceProposal,
  sourcePerson,
  signersOf,
} = fakeSource;
const PAUSE_MS = 150;
const LIMITED =
  "Acabou o limite do dia de consultas de assinatura ao sistema de origem.";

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
    "TRUNCATE readings, contracts, contract_status_changes, sheet_syncs, signature_sweeps, contract_signatures, contract_pendencies, contract_refreshes, contract_actions, audit_runs, contract_audits, contract_reviews, bot_reviews, review_feedback, source_usage;",
  );
});

async function read(contracts) {
  source.setContracts(contracts);
  const { id } = await orchestrator.requestReading();
  const reading = await orchestrator.waitForReading(id);
  expect(reading.status).toBe("done");
  return reading;
}

async function sweep() {
  const { id } = await orchestrator.requestSignatureSweep();
  return orchestrator.waitForSignatureSweep(id);
}

async function refresh(sourceCode) {
  const { id } = await orchestrator.requestContractRefresh(sourceCode);
  return orchestrator.waitForContractRefresh(id);
}

async function audit() {
  const { id } = await orchestrator.requestAuditRun();
  return orchestrator.waitForAuditRun(id);
}

async function list() {
  const response = await fetch(
    `${orchestrator.origin}/api/v1/contracts?${new URLSearchParams({ status: "approved", signature: "all" })}`,
    await orchestrator.asOperator(),
  );
  expect(response.status).toBe(200);
  return response.json();
}

function signaturesOf(body) {
  return Object.fromEntries(
    body.contracts.map((contract) => [
      contract.source_code,
      contract.signature,
    ]),
  );
}

// An open request for each contract, signed by the broker and waiting for the buyer
function openRequests(ids) {
  source.setProposals(
    ids.map((id) => sourceProposal(id, [[100 + id, REQUEST.open]])),
  );

  for (const id of ids) {
    source.setSignatures(
      100 + id,
      signersOf({ broker: SIGNATURE.signed, buyer: SIGNATURE.waiting }),
    );
  }
}

// What the worker counted today, by kind
async function usedToday() {
  const { rows } = await database.query(
    "SELECT kind, count FROM source_usage WHERE day = (now() AT TIME ZONE 'America/Sao_Paulo')::date;",
  );

  return Object.fromEntries(rows.map((row) => [row.kind, row.count]));
}

describe("Worker process", () => {
  describe("The pause between two requests to the source system", () => {
    beforeAll(async () => {
      worker = await orchestrator.startWorker({
        env: { SOURCE_PAUSE_MS: String(PAUSE_MS) },
      });
    });

    afterAll(async () => {
      await orchestrator.stopWorker(worker);
    });

    test("Sends one request at a time, whatever job sends it, with the pause after each one", async () => {
      await read([
        sourceContract(1),
        sourceContract(2),
        sourceContract(3, { review: { status: STATUS.pending } }),
        sourceContract(4, { review: { status: STATUS.pending } }),
      ]);
      openRequests([1, 2, 3]);

      // A sweep and the refresh of one contract at the same time
      const [swept, refreshed] = await Promise.all([sweep(), refresh(3)]);

      expect(swept.status).toBe("done");
      expect(refreshed.status).toBe("done");

      const spans = source.state.timeline.toSorted(
        (first, second) => first.start - second.start,
      );
      const gaps = spans
        .slice(1)
        .map((span, index) => span.start - spans[index].end);

      // The reading, the sweep and the refresh
      expect(spans.length).toBeGreaterThan(10);
      expect(source.state.maxInFlight).toBe(1);
      expect(Math.min(...gaps)).toBeGreaterThanOrEqual(PAUSE_MS - 5);
    });
  });

  describe("The daily limits of the costly requests to the source system", () => {
    beforeAll(async () => {
      worker = await orchestrator.startWorker({
        env: {
          SIGNATURE_DETAIL_DAILY_LIMIT: "5",
          REGISTRATION_DAILY_LIMIT: "10",
        },
      });
    });

    afterAll(async () => {
      await orchestrator.stopWorker(worker);
    });

    test("A sweep reads the open requests up to its share of the day's limit and leaves the rest for another day", async () => {
      await read([1, 2, 3, 4, 5, 6].map((id) => sourceContract(id)));
      openRequests([1, 2, 3, 4, 5, 6]);

      const result = await sweep();

      // 4 of the day's 5: the rest is for one contract at a time
      expect(result).toMatchObject({
        status: "done",
        target_count: 6,
        checked_count: 4,
        failed_count: 0,
        waiting_count: 2,
        cities: [
          expect.objectContaining({
            code: "10",
            target_count: 6,
            checked_count: 4,
            waiting_count: 2,
          }),
        ],
      });
      expect(source.state.detailRequests).toHaveLength(4);

      const states = Object.values(signaturesOf(await list())).map(
        (signature) => signature.state,
      );

      expect(states.filter((state) => state === "missing_buyer")).toHaveLength(
        4,
      );
      expect(states.filter((state) => state === "unchecked")).toHaveLength(2);
      expect(await usedToday()).toEqual({ signature_detail: 4 });
    });

    test("Gives the rest of the day's limit to one contract at a time, and past it the contract keeps what it had", async () => {
      await read([1, 2, 3, 4, 5, 6].map((id) => sourceContract(id)));
      openRequests([1, 2, 3, 4, 5, 6]);
      await sweep();

      const unread = Object.entries(signaturesOf(await list()))
        .filter(([, signature]) => signature.state === "unchecked")
        .map(([code]) => Number(code));

      expect(unread).toHaveLength(2);
      expect((await refresh(unread[0])).status).toBe("done");
      expect((await refresh(unread[1])).status).toBe("done");

      const signatures = signaturesOf(await list());

      expect(signatures[unread[0]].state).toBe("missing_buyer");
      expect(signatures[unread[1]]).toMatchObject({
        state: "unavailable",
        error: LIMITED,
      });
      // The fifth of the day's five, and none past it
      expect(source.state.detailRequests).toHaveLength(5);
      expect(await usedToday()).toEqual({ signature_detail: 5 });
    });

    test("Counts again on a new day, and reads first the requests left the day before", async () => {
      await read([1, 2, 3, 4, 5, 6].map((id) => sourceContract(id)));
      openRequests([1, 2, 3, 4, 5, 6]);
      await sweep();
      const readBefore = new Set(source.state.detailRequests);

      await database.query("UPDATE source_usage SET day = day - 1;");
      const result = await sweep();

      expect(result).toMatchObject({ checked_count: 4, waiting_count: 2 });

      const readNow = source.state.detailRequests.slice(4);

      expect(readNow).toHaveLength(4);
      expect(readNow.slice(0, 2).every((code) => !readBefore.has(code))).toBe(
        true,
      );
      expect(new Set(source.state.detailRequests).size).toBe(6);
    });

    test("An audit run reads registrations up to its share of the day's limit and leaves the rest for the next run", async () => {
      await read([1, 2, 3, 4, 5].map((id) => sourceContract(id)));
      source.setPeople([1, 2, 3, 4, 5].map((id) => sourcePerson(id)));

      const result = await audit();

      // Three requests each (the search, the registration and its attachments): the third contract
      // starts within the share of 8 of the day's 10, and none after it
      expect(result).toMatchObject({
        status: "done",
        target_count: 3,
        audited_count: 3,
        failed_count: 0,
        waiting_count: 2,
        cities: [
          expect.objectContaining({
            code: "10",
            target_count: 3,
            audited_count: 3,
            waiting_count: 2,
          }),
        ],
      });
      expect(await usedToday()).toEqual({ registration: 9 });
    });
  });
});
