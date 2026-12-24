import retry from "async-retry";
import database from "#infra/database.js";
import fakeSource from "#tests/fake-source.js";
import orchestrator from "#tests/orchestrator.js";

const {
  STATUS,
  REQUEST,
  SIGNATURE,
  INTEGRATION,
  sourceContract,
  sourceProposal,
  sourcePerson,
  signersOf,
  correctionRequest,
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
    "TRUNCATE readings, contracts, contract_integrations, contract_status_changes, sheet_syncs, signature_sweeps, contract_signatures, contract_pendencies, contract_refreshes, contract_actions, audit_runs, contract_audits, contract_reviews, bot_reviews, review_feedback, source_usage, bot_attendances, bot_attendance_steps;",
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

function pending(id) {
  return sourceContract(id, { review: { status: STATUS.pending } });
}

// The pendência of each contract with one, by code
async function pendencies() {
  const response = await fetch(
    `${orchestrator.origin}/api/v1/contracts?${new URLSearchParams({ status: "pending", signature: "all" })}`,
    await orchestrator.asOperator(),
  );
  expect(response.status).toBe(200);
  const body = await response.json();

  return Object.fromEntries(
    body.contracts.map((contract) => [contract.source_code, contract.pendency]),
  );
}

// A reviewer's request still open in the chat of the contract
function askedFor(id) {
  source.setChat(id, [
    correctionRequest(id * 100, "2026-12-01T10:00:00.000", {
      field: "Documents › Address",
      note: "ENVIAR O COMPROVANTE DE ENDEREÇO",
    }),
  ]);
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

  describe("Seeing which contracts are in the ERP", () => {
    beforeAll(async () => {
      worker = await orchestrator.startWorker();
    });

    afterAll(async () => {
      await orchestrator.stopWorker(worker);
    });

    test("Costs no request: a sweep reads the pages of the list and the open requests, as before", async () => {
      await read([1, 2, 3, 4, 5].map((id) => sourceContract(id)));
      openRequests([1, 2, 3, 4, 5]);
      source.setIntegrations(1, []);
      source.setIntegrations(2, [{ number: 9002, state: INTEGRATION.deleted }]);
      source.state.requests.length = 0;

      expect((await sweep()).status).toBe("done");

      const asked = Object.groupBy(source.state.requests, (request) => request);
      expect(
        Object.fromEntries(
          Object.entries(asked).map(([request, all]) => [request, all.length]),
        ),
      ).toEqual({
        "POST /sign-in": 1,
        "POST /proposals": 3,
        "POST /signing-status": 5,
      });

      const { contracts } = await list();
      expect(
        contracts.map(({ source_code, integration }) => [
          source_code,
          integration.state,
        ]),
      ).toEqual([
        [1, "none"],
        [2, "undone"],
        [3, "integrated"],
        [4, "integrated"],
        [5, "integrated"],
      ]);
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

  describe("The daytime audit", () => {
    // Three requests a contract (the search, the registration and its attachments): room for three
    beforeAll(async () => {
      worker = await orchestrator.startWorker({
        env: {
          DAYTIME_AUDIT_CRON: "0 4 29 2 *",
          DAYTIME_AUDIT_CONTRACTS: "2",
          DAYTIME_REGISTRATION_DAILY_LIMIT: "9",
          REGISTRATION_DAILY_LIMIT: "10",
        },
      });
    });

    afterAll(async () => {
      await orchestrator.stopWorker(worker);
    });

    async function runs() {
      const { rows } = await database.query(
        "SELECT status, scope, target_count, audited_count, waiting_count FROM audit_runs ORDER BY created_at;",
      );
      return rows;
    }

    // Asks for the next daytime run and waits until it is over
    async function daytimeAudit() {
      const before = (await runs()).length;
      await orchestrator.sendDaytimeAuditJob();

      return retry(async () => {
        const run = (await runs())[before];

        if (run?.status !== "done") {
          throw new Error("The daytime run is not over yet");
        }

        return run;
      }, orchestrator.waitingFor(30));
    }

    async function auditedContracts() {
      const { rows } = await database.query(
        "SELECT source_code FROM contracts JOIN contract_audits ON contract_audits.contract_id = contracts.id ORDER BY source_code;",
      );
      return rows.map((row) => Number(row.source_code));
    }

    test("Is scheduled where DAYTIME_AUDIT_CRON says when, in Brasília's time", async () => {
      const { rows } = await database.query(
        "SELECT cron, timezone FROM pgboss.schedule WHERE name = 'daytime-audit';",
      );

      expect(rows).toEqual([
        { cron: "0 4 29 2 *", timezone: "America/Sao_Paulo" },
      ]);
      expect(worker.readOutput()).toContain(
        "[worker] daytime audit at 0 4 29 2 * (America/Sao_Paulo)",
      );
    });

    test("Reads a few approved contracts at a time, with a limit apart from the night's", async () => {
      await read([
        pending(1),
        ...[2, 3, 4, 5, 6].map((id) => sourceContract(id)),
      ]);
      source.setPeople([1, 2, 3, 4, 5, 6].map((id) => sourcePerson(id)));
      // The day's limit of the night, the menu and the bot is over
      await database.query(
        "INSERT INTO source_usage (day, kind, count, daily_limit) VALUES ((now() AT TIME ZONE 'America/Sao_Paulo')::date, 'registration', 10, 10);",
      );

      expect(await daytimeAudit()).toEqual({
        status: "done",
        scope: "approved",
        target_count: 2,
        audited_count: 2,
        waiting_count: 3,
      });
      // The newest ones never audited; the one on its way is the night's
      expect(await auditedContracts()).toEqual([5, 6]);
      expect(await usedToday()).toEqual({
        registration: 10,
        daytime_registration: 6,
      });

      // The next time goes on with the ones left, up to the limit of its own
      expect(await daytimeAudit()).toMatchObject({
        target_count: 1,
        audited_count: 1,
        waiting_count: 2,
      });
      expect(await auditedContracts()).toEqual([4, 5, 6]);
      expect(await usedToday()).toEqual({
        registration: 10,
        daytime_registration: 9,
      });
    });

    test("Leaves the room of the night's audit as it was", async () => {
      await read([1, 2, 3, 4, 5].map((id) => sourceContract(id)));
      source.setPeople([1, 2, 3, 4, 5].map((id) => sourcePerson(id)));
      await daytimeAudit();

      // Its share of 8 of the day's 10, as if the daytime audit had not run
      expect(await audit()).toMatchObject({ audited_count: 3 });
      expect(await usedToday()).toEqual({
        registration: 9,
        daytime_registration: 6,
      });
    });

    test("Has the approved contracts to itself: the nightly audit reads only the ones on their way", async () => {
      source.setContracts([pending(1), sourceContract(2), sourceContract(3)]);
      source.setPeople([1, 2, 3].map((id) => sourcePerson(id)));

      await orchestrator.sendNightlyJob();
      await retry(async () => {
        if ((await runs())[0]?.status !== "done") {
          throw new Error("The nightly audit is not over yet");
        }
      }, orchestrator.waitingFor(60));

      expect(await runs()).toEqual([
        {
          status: "done",
          scope: "open",
          target_count: 1,
          audited_count: 1,
          waiting_count: 0,
        },
      ]);
      expect(await auditedContracts()).toEqual([1]);
    });

    test("Skips its time while another run is on its way", async () => {
      await read([sourceContract(1)]);
      await database.query(
        "INSERT INTO audit_runs (status) VALUES ('running');",
      );
      const skipped =
        "[worker] daytime audit skipped: an audit run is on its way";

      expect(worker.readOutput()).not.toContain(skipped);
      await orchestrator.sendDaytimeAuditJob();
      await retry(() => {
        if (!worker.readOutput().includes(skipped)) {
          throw new Error("The daytime audit was not asked for yet");
        }
      }, orchestrator.waitingFor(30));

      expect(await runs()).toHaveLength(1);
      expect(await usedToday()).toEqual({});
    });
  });

  describe("The readings without the chats (READING_CHATS=off)", () => {
    beforeAll(async () => {
      worker = await orchestrator.startWorker({
        env: { READING_CHATS: "off" },
      });
    });

    afterAll(async () => {
      await orchestrator.stopWorker(worker);
    });

    test("A reading counts the contracts from the list alone, without opening a chat", async () => {
      askedFor(1);

      const reading = await read([pending(1), pending(2), sourceContract(3)]);

      expect(source.state.chatRequests).toEqual([]);
      expect(reading).toMatchObject({
        status: "done",
        contract_count: 3,
        chat_total: null,
        chat_finished_at: null,
        cities: [expect.objectContaining({ code: "10", chat_total: null })],
      });
      expect(await pendencies()).toEqual({
        1: expect.objectContaining({ items: null }),
        2: expect.objectContaining({ items: null }),
      });
    });

    test("Each contract keeps the pendência read last, and the refresh of a row still reads its chat", async () => {
      askedFor(1);
      await read([pending(1)]);

      expect((await refresh(1)).status).toBe("done");
      expect(source.state.chatRequests).toEqual([1]);

      const refreshed = (await pendencies())[1];

      expect(refreshed.items).toHaveLength(1);

      source.state.chatRequests.length = 0;
      await read([pending(1)]);

      expect(source.state.chatRequests).toEqual([]);
      expect((await pendencies())[1]).toEqual(refreshed);
    });

    test("The nightly round goes from the list straight to the signatures and the registrations", async () => {
      source.setContracts([pending(1), sourceContract(2)]);
      askedFor(1);
      openRequests([2]);
      source.setPeople([1, 2].map((id) => sourcePerson(id)));
      // The round ends keeping the review bot's opinions, after the audit run
      const timesKept = () =>
        worker.readOutput().split("[worker] review opinions:").length - 1;
      const keptBefore = timesKept();
      const before = new Date();

      await orchestrator.sendNightlyJob();
      await retry(() => {
        if (timesKept() === keptBefore) {
          throw new Error("The nightly round is not over yet");
        }
      }, orchestrator.waitingFor(60));

      const since = async (table, columns) => {
        const { rows } = await database.query({
          text: `SELECT ${columns} FROM ${table} WHERE created_at > $1;`,
          values: [before],
        });
        return rows;
      };

      expect(source.state.chatRequests).toEqual([]);
      expect(await since("readings", "status, chat_total")).toEqual([
        { status: "done", chat_total: null },
      ]);
      expect(await since("signature_sweeps", "status, checked_count")).toEqual([
        { status: "done", checked_count: 1 },
      ]);
      expect(await since("audit_runs", "status, audited_count")).toEqual([
        { status: "done", audited_count: 2 },
      ]);
    });
  });

  describe("Only the nightly reading reads the chats (READING_CHATS=night)", () => {
    // Today in Brasília, the launch date that puts city 10 in its launch round
    const today = new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Sao_Paulo",
    }).format(new Date());

    beforeAll(async () => {
      worker = await orchestrator.startWorker({
        env: { READING_CHATS: "night", SOURCE_LAUNCH_DATES: `10:${today}` },
      });
    });

    afterAll(async () => {
      await orchestrator.stopWorker(worker);
    });

    // The rows of a table created after a moment, once they are all done
    async function doneSince(table, columns, moment) {
      return retry(async () => {
        const { rows } = await database.query({
          text: `SELECT status, ${columns} FROM ${table} WHERE created_at > $1 ORDER BY created_at;`,
          values: [moment],
        });

        if (rows.length === 0 || rows.some((row) => row.status !== "done")) {
          throw new Error(`The ${table} are not done yet`);
        }

        return rows;
      }, orchestrator.waitingFor(60));
    }

    function inReview(id) {
      return sourceContract(id, { review: { status: STATUS.inReview } });
    }

    test("A reading asked for on the screen counts the contracts from the list alone", async () => {
      askedFor(1);

      const reading = await read([pending(1), inReview(3)]);

      expect(source.state.chatRequests).toEqual([]);
      expect(reading).toMatchObject({
        status: "done",
        contract_count: 2,
        chat_total: null,
      });
      expect((await pendencies())[1]).toEqual(
        expect.objectContaining({ items: null }),
      );
    });

    test("The nightly round reads every chat, and the readings of the day keep what it read", async () => {
      source.setContracts([pending(1), inReview(3)]);
      askedFor(1);
      source.setPeople([1, 3].map((id) => sourcePerson(id)));
      const timesKept = () =>
        worker.readOutput().split("[worker] review opinions:").length - 1;
      const keptBefore = timesKept();
      const before = new Date();

      await orchestrator.sendNightlyJob();
      await retry(() => {
        if (timesKept() === keptBefore) {
          throw new Error("The nightly round is not over yet");
        }
      }, orchestrator.waitingFor(60));

      expect([...source.state.chatRequests].sort()).toEqual([1, 3]);
      expect(await doneSince("readings", "chat_total", before)).toEqual([
        { status: "done", chat_total: 2 },
      ]);
      expect(await doneSince("audit_runs", "audited_count", before)).toEqual([
        { status: "done", audited_count: 2 },
      ]);

      const night = (await pendencies())[1];

      expect(night.items).toHaveLength(1);

      source.state.chatRequests.length = 0;
      const day = await read([pending(1), inReview(3)]);

      expect(source.state.chatRequests).toEqual([]);
      expect(day.chat_total).toBeNull();
      expect((await pendencies())[1]).toEqual(night);
    });

    test("The launch round's reading counts the contracts from the list alone too", async () => {
      askedFor(1);
      source.setContracts([pending(1), inReview(3)]);
      const before = new Date();

      await orchestrator.sendLaunchRoundJob();

      expect(
        await doneSince("readings", "only_cities, chat_total", before),
      ).toEqual([{ status: "done", only_cities: ["10"], chat_total: null }]);
      expect(await doneSince("signature_sweeps", "id", before)).toHaveLength(1);
      expect(source.state.chatRequests).toEqual([]);
    });
  });
});
