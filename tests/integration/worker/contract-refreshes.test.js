import retry from "async-retry";
import database from "#infra/database.js";
import fakeSource from "#tests/fake-source.js";
import orchestrator from "#tests/orchestrator.js";

const {
  STATUS,
  REQUEST,
  SIGNATURE,
  REQUEST_STATE,
  sourceContract,
  sourcePerson,
  sourceProposal,
  signersOf,
  correctionRequest,
  requestStatusChange,
  robotState,
} = fakeSource;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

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
    "TRUNCATE readings, contracts, contract_integrations, contract_status_changes, sheet_syncs, signature_sweeps, contract_signatures, contract_pendencies, contract_refreshes, contract_actions, audit_runs, contract_audits, contract_reviews, bot_reviews, review_feedback, bot_attendances, bot_attendance_steps;",
  );
});

function pending(id, overrides = {}) {
  return sourceContract(id, {
    review: { status: STATUS.pending },
    ...overrides,
  });
}

async function read(contracts) {
  source.setContracts(contracts);
  const { id } = await orchestrator.requestReading();
  const reading = await orchestrator.waitForReading(id);
  expect(reading.status).toBe("done");
  return reading;
}

async function refresh(sourceCode) {
  const { id } = await orchestrator.requestContractRefresh(sourceCode);
  return orchestrator.waitForContractRefresh(id);
}

// Forgets what the reading asked for, to see only what the refresh asks
function forgetRequests() {
  for (const list of [
    source.state.requests,
    source.state.searches,
    source.state.chatRequests,
    source.state.detailRequests,
  ]) {
    list.length = 0;
  }
}

async function listed(status) {
  const response = await fetch(
    `${orchestrator.origin}/api/v1/contracts?status=${status}&signature=all`,
    await orchestrator.asOperator(),
  );
  expect(response.status).toBe(200);
  const body = await response.json();

  return Object.fromEntries(
    body.contracts.map((contract) => [contract.source_code, contract]),
  );
}

describe("Worker process", () => {
  describe("Reading one contract again", () => {
    test("Searches it by its code and saves its status, its chat and its signature, leaving the others as they were", async () => {
      source.setChat(1, [
        correctionRequest(201, "2026-12-01T09:00:00.000", {
          field: "Personal data › Name",
        }),
      ]);
      const reading = await read([pending(1), pending(2)]);

      // In the source, the name was fixed, the robot asks for a document, and the buyer has to sign
      source.setContracts([pending(1), sourceContract(2)]);
      source.setChat(1, [
        correctionRequest(201, "2026-12-01T09:00:00.000", {
          field: "Personal data › Name",
        }),
        requestStatusChange(202, "2026-12-02T09:00:00.000", {
          requestId: 201,
          state: REQUEST_STATE.resolved,
        }),
        robotState(203, "2026-12-02T10:00:00.000", {
          missing: ["Proof of address"],
        }),
      ]);
      source.setProposals([sourceProposal(1, [[101, REQUEST.open]])]);
      source.setSignatures(
        101,
        signersOf({ broker: SIGNATURE.signed, buyer: SIGNATURE.waiting }),
      );
      forgetRequests();

      const result = await refresh(1);

      expect(result).toEqual({
        id: result.id,
        source_code: 1,
        status: "done",
        status_before: "pending",
        status_after: "pending",
        error: null,
        created_at: expect.stringMatching(ISO),
        started_at: expect.stringMatching(ISO),
        finished_at: expect.stringMatching(ISO),
      });
      // A search in the contract list and one in the list of signature requests, never the whole list: the
      // only pass is the one of the reading before
      expect(source.state.searches.toSorted()).toEqual(["1", "1"]);
      expect(source.state.passes).toBe(1);
      expect(source.state.chatRequests).toEqual([1]);
      expect(source.state.detailRequests).toEqual([101]);

      const contracts = await listed("pending");

      expect(contracts[1]).toMatchObject({
        status: "pending",
        refreshed_at: expect.stringMatching(ISO),
        signature: {
          state: "missing_buyer",
          error: null,
          checked_at: expect.stringMatching(ISO),
        },
        pendency: {
          items: [
            {
              kind: "missing",
              text: "Proof of address",
              from: "automatic",
              at: "2026-12-02T13:00:00.000Z",
            },
          ],
          error: null,
        },
      });
      expect(Date.parse(contracts[1].refreshed_at)).toBeGreaterThan(
        Date.parse(reading.finished_at),
      );
      // The other contract stays as the reading saw it, though it was approved in the meantime
      expect(contracts[2]).toMatchObject({
        status: "pending",
        refreshed_at: null,
      });

      const changes = await database.query(
        "SELECT count(*)::int AS count FROM contract_status_changes WHERE refresh_id IS NOT NULL;",
      );
      expect(changes.rows[0].count).toBe(0);
    });

    test("Records the new status and reads what it needs when the contract moved to another list", async () => {
      await read([sourceContract(1, { review: { status: STATUS.inReview } })]);

      source.setContracts([pending(1)]);
      source.setChat(1, [
        robotState(201, "2026-12-02T10:00:00.000", {
          fix: ["Marital status"],
        }),
      ]);
      source.setProposals([sourceProposal(1)]);
      forgetRequests();

      const result = await refresh(1);

      expect(result).toMatchObject({
        status: "done",
        status_before: "in_review",
        status_after: "pending",
        error: null,
      });
      expect(source.state.chatRequests).toEqual([1]);

      const contracts = await listed("pending");

      expect(contracts[1]).toMatchObject({
        status: "pending",
        signature: { state: "not_sent", error: null },
        pendency: {
          items: [
            expect.objectContaining({ kind: "fix", text: "Marital status" }),
          ],
        },
      });

      const changes = await database.query({
        text: `
          SELECT reading_id, refresh_id, previous_status, status
          FROM contract_status_changes
          WHERE refresh_id IS NOT NULL;
        `,
      });
      expect(changes.rows).toEqual([
        {
          reading_id: null,
          refresh_id: result.id,
          previous_status: "in_review",
          status: "pending",
        },
      ]);
    });

    test("Sees when the contract was approved and whether it is in the ERP, with the same two searches", async () => {
      await read([sourceContract(1), sourceContract(2)]);
      source.setContracts([
        sourceContract(1, {
          review: { status: STATUS.approved, since: "2026-12-02T08:15:00" },
        }),
        sourceContract(2),
      ]);
      source.setProposals([sourceProposal(1), sourceProposal(2)]);
      source.setIntegrations(1, []);
      forgetRequests();

      expect((await refresh(1)).status).toBe("done");

      expect(source.state.searches.toSorted()).toEqual(["1", "1"]);
      const contracts = await listed("approved");
      expect(contracts[1]).toMatchObject({
        approved_at: "2026-12-02T11:15:00.000Z",
        integration: {
          state: "none",
          checked_at: expect.stringMatching(ISO),
        },
      });
      expect(contracts[2]).toMatchObject({
        approved_at: null,
        integration: { state: "unchecked", checked_at: null },
      });
    });

    test("Fails when the contract no longer shows up in the list, changing nothing", async () => {
      await read([pending(1)]);
      source.setContracts([]);

      const result = await refresh(1);

      expect(result).toMatchObject({
        status: "failed",
        status_before: null,
        status_after: null,
        error: {
          name: "SourceError",
          message:
            "O contrato não apareceu na busca da lista do sistema de origem.",
          action:
            "Ele pode ter saído do período que o Terene lê. Clique em Ler agora para conferir a lista toda.",
        },
      });

      const contracts = await listed("pending");

      expect(contracts[1].refreshed_at).toBeNull();
    });

    test("Saves the status and keeps what the chat showed before when the chat is refused", async () => {
      source.setChat(1, [
        robotState(201, "2026-12-01T10:00:00.000", {
          missing: ["Proof of address"],
        }),
      ]);
      await read([pending(1)]);
      source.failChat(1);

      const result = await refresh(1);

      expect(result).toMatchObject({
        status: "done",
        status_before: "pending",
        status_after: "pending",
      });

      const contracts = await listed("pending");

      expect(contracts[1]).toMatchObject({
        refreshed_at: expect.stringMatching(ISO),
        pendency: {
          items: [expect.objectContaining({ text: "Proof of address" })],
          error: "O sistema de origem recusou a consulta do chat (HTTP 500).",
        },
      });
    });

    test("Shows on the list when the contract was read again", async () => {
      await read([pending(1)]);
      await refresh(1);

      const response = await fetch(
        `${orchestrator.origin}/contratos?status=pending`,
        await orchestrator.asOperator(),
      );
      const html = await response.text();

      // A check mark on the button, with the time in its tooltip
      expect(html).toMatch(
        /aria-label="Atualizar QD 01 LT 01, atualizado \d{2}\/\d{2} às \d{2}h\d{2}"/,
      );
      expect(html).toMatch(
        /title="Atualizado \d{2}\/\d{2} às \d{2}h\d{2}\. Clique para atualizar de novo\."/,
      );
      // Only on the button, so the row keeps its height
      expect(html).not.toMatch(/>\s*atualizado/);
    });
  });

  describe("The nightly reading", () => {
    test("Is scheduled for 3:00 in Brasília's time", async () => {
      const result = await database.query(
        "SELECT name, cron, timezone FROM pgboss.schedule;",
      );

      expect(result.rows).toEqual([
        {
          name: "nightly-refresh",
          cron: "0 3 * * *",
          timezone: "America/Sao_Paulo",
        },
      ]);
    });

    test("Reads the list and the chats, sweeps the signatures, then audits the registrations", async () => {
      source.setContracts([pending(1), sourceContract(2)]);
      source.setPeople([sourcePerson(1), sourcePerson(2, { mother: "" })]);
      source.setProposals([
        sourceProposal(1, [[101, REQUEST.open]]),
        sourceProposal(2, [[102, REQUEST.done]]),
      ]);
      source.setSignatures(
        101,
        signersOf({ broker: SIGNATURE.waiting, buyer: SIGNATURE.signed }),
      );

      // What pg-boss does at 3:00
      await orchestrator.sendNightlyJob();

      const reading = await retry(async () => {
        const result = await database.query(
          "SELECT id FROM readings ORDER BY created_at DESC LIMIT 1;",
        );

        if (result.rowCount === 0) {
          throw new Error("No reading yet");
        }

        return orchestrator.waitForReading(result.rows[0].id);
      }, orchestrator.waitingFor(10));

      expect(reading).toMatchObject({ status: "done", chat_total: 1 });
      expect(reading.chat_finished_at).toMatch(ISO);

      const sweep = await retry(async () => {
        const response = await fetch(
          `${orchestrator.origin}/api/v1/signature-sweeps`,
          await orchestrator.asOperator(),
        );
        const [latest] = await response.json();

        if (!latest) {
          throw new Error("No sweep yet");
        }

        return orchestrator.waitForSignatureSweep(latest.id);
      }, orchestrator.waitingFor(10));

      expect(sweep).toMatchObject({
        status: "done",
        reading_id: reading.id,
        error: null,
      });
      expect(Date.parse(sweep.created_at)).toBeGreaterThanOrEqual(
        Date.parse(reading.chat_finished_at),
      );
      expect((await listed("pending"))[1].signature.state).toBe("company_only");
      expect((await listed("approved"))[2].signature.state).toBe("signed");

      const run = await retry(async () => {
        const response = await fetch(
          `${orchestrator.origin}/api/v1/audit-runs`,
          await orchestrator.asAdministrator(),
        );
        const [latest] = await response.json();

        if (!latest) {
          throw new Error("No audit run yet");
        }

        return orchestrator.waitForAuditRun(latest.id);
      }, orchestrator.waitingFor(10));

      expect(run).toMatchObject({
        status: "done",
        reading_id: reading.id,
        audited_count: 2,
        error: null,
      });
      expect(Date.parse(run.created_at)).toBeGreaterThanOrEqual(
        Date.parse(sweep.finished_at),
      );
    });

    test("Is turned off by an empty NIGHTLY_REFRESH_CRON", async () => {
      const other = await orchestrator.startWorker({
        env: { NIGHTLY_REFRESH_CRON: "" },
      });
      await orchestrator.stopWorker(other);

      const result = await database.query("SELECT name FROM pgboss.schedule;");

      expect(result.rows).toEqual([]);
    });
  });

  describe("Reading again a contract of another city", () => {
    const BETA = { id: "20", name: "Cidade Beta" };

    beforeAll(async () => {
      await orchestrator.stopWorker(worker);
      worker = await orchestrator.startWorker({
        env: { SOURCE_CITIES: "10,20" },
      });
    });

    afterAll(async () => {
      await orchestrator.stopWorker(worker);
      worker = await orchestrator.startWorker();
    });

    test("Searches it in the lists of its own city", async () => {
      await read([sourceContract(1), sourceContract(2, { city: BETA })]);
      source.setContracts([
        sourceContract(1),
        sourceContract(2, {
          city: BETA,
          review: { status: STATUS.approvedWithPending },
        }),
      ]);
      source.setProposals([
        sourceProposal(2, [[102, REQUEST.open]], { city: BETA.id }),
      ]);
      source.setSignatures(
        102,
        signersOf({ broker: SIGNATURE.signed, buyer: SIGNATURE.waiting }),
      );
      source.state.listBodies.length = 0;
      source.state.signatureCities.length = 0;
      forgetRequests();

      const result = await refresh(2);

      expect(result).toMatchObject({
        status: "done",
        status_before: "approved",
        status_after: "approved_with_pending",
      });
      expect(source.state.listBodies.map((body) => body.city)).toEqual(["20"]);
      expect(source.state.signatureCities).toEqual(["20"]);
      expect((await listed("approved_with_pending"))[2]).toMatchObject({
        city: "Cidade Beta",
        signature: { state: "missing_buyer" },
      });
    });
  });
});
