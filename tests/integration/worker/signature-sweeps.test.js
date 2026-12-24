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
  signers,
  signersOf,
} = fakeSource;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const HTTP_500 =
  "O sistema de origem recusou a consulta do pedido de assinatura (HTTP 500).";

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

async function list(query = {}) {
  const response = await fetch(
    `${orchestrator.origin}/api/v1/contracts?${new URLSearchParams({ status: "approved", signature: "all", ...query })}`,
    await orchestrator.asOperator(),
  );
  expect(response.status).toBe(200);
  return response.json();
}

function bySourceCode(body) {
  return Object.fromEntries(
    body.contracts.map((contract) => [contract.source_code, contract]),
  );
}

function statesOf(body) {
  return Object.fromEntries(
    body.contracts.map((contract) => [
      contract.source_code,
      contract.signature.state,
    ]),
  );
}

// Open requests 1xx for the contracts given, each with its broker's and buyer's signatures
function openRequests(entries) {
  source.setProposals(
    entries.map(([id]) => sourceProposal(id, [[100 + id, REQUEST.open]])),
  );

  for (const [id, broker, buyer] of entries) {
    source.setSignatures(100 + id, signersOf({ broker, buyer }));
  }
}

describe("Worker process", () => {
  describe("Sweeping the signatures of the approved and pending contracts", () => {
    test("Reads the open requests of the approved and pending contracts and saves where each one stands", async () => {
      const reading = await read([
        sourceContract(1),
        sourceContract(2),
        sourceContract(3),
        sourceContract(4),
        sourceContract(5),
        sourceContract(6),
        sourceContract(7),
        sourceContract(8, { review: { status: STATUS.approvedWithPending } }),
        sourceContract(9, { review: { status: STATUS.pending } }),
        sourceContract(10),
        sourceContract(11),
        sourceContract(12, { broker: null }),
      ]);
      source.setProposals([
        sourceProposal(1, [[101, REQUEST.open]]),
        sourceProposal(2, [[102, REQUEST.open]]),
        sourceProposal(3, [[103, REQUEST.open]]),
        sourceProposal(4, [[104, REQUEST.open]]),
        sourceProposal(5, [[105, REQUEST.done]]),
        sourceProposal(6),
        sourceProposal(7, [
          [107, REQUEST.dropped],
          [117, REQUEST.open],
        ]),
        sourceProposal(8, [[108, REQUEST.open]]),
        sourceProposal(9, [[109, REQUEST.open]]),
        sourceProposal(10, [[110, REQUEST.open]]),
        sourceProposal(12, [[112, REQUEST.open]]),
      ]);
      // The link never reached the broker, and the team marked the signature in the signing service
      source.setSignatures(
        101,
        signersOf({ broker: SIGNATURE.notFound, buyer: SIGNATURE.signed }),
      );
      source.setSignatures(
        102,
        signersOf({ broker: SIGNATURE.signed, buyer: SIGNATURE.waiting }),
      );
      source.setSignatures(
        103,
        signersOf({ broker: SIGNATURE.waiting, buyer: SIGNATURE.waiting }),
      );
      source.setSignatures(
        104,
        signersOf({ broker: SIGNATURE.signed, buyer: SIGNATURE.signed }),
      );
      // A couple who both buy: one of them was not found by the source, since the team fixed the
      // contact straight in the signing service. The witness and the seller signed after them, so the
      // signing service went on: the buyers are done.
      source.setSignatures(
        117,
        signers(
          ["AGENT", SIGNATURE.signed],
          ["BUYER", SIGNATURE.notFound],
          ["SPOUSE OF BUYER", SIGNATURE.signed],
          ["BUYER", SIGNATURE.signed],
          ["SPOUSE OF BUYER", SIGNATURE.notFound],
          ["ALFA - WITNESS", SIGNATURE.signed],
          ["ALFA - SELLER", SIGNATURE.signed],
          ["ALFA - ANNEX", SIGNATURE.waiting],
        ),
      );
      // One buyer signed, so the broker did before; the spouse still has to
      source.setSignatures(
        108,
        signers(
          ["AGENT", SIGNATURE.waiting],
          ["BUYER", SIGNATURE.signed],
          ["SPOUSE OF BUYER", SIGNATURE.waiting],
          ["ALFA - WITNESS", SIGNATURE.waiting],
        ),
      );
      // A buyer not found, and nobody of the company signed yet: the buyer may still be missing
      source.setSignatures(
        109,
        signersOf({ broker: SIGNATURE.signed, buyer: SIGNATURE.notFound }),
      );
      source.failDetail(110);
      // No broker in the contract, so none in the request
      source.setSignatures(
        112,
        signers(
          ["BUYER", SIGNATURE.signed],
          ["ALFA - WITNESS", SIGNATURE.waiting],
        ),
      );

      const result = await sweep();

      expect(result).toEqual({
        id: result.id,
        status: "done",
        only_cities: null,
        reading_id: reading.id,
        reading_finished_at: reading.finished_at,
        contract_count: 12,
        listed_count: 11,
        target_count: 9,
        checked_count: 8,
        failed_count: 1,
        waiting_count: 0,
        unknown_signers: 0,
        // The same counters city by city, for the accounts that see some cities
        cities: [
          {
            code: "10",
            contract_count: 12,
            listed_count: 11,
            target_count: 9,
            checked_count: 8,
            failed_count: 1,
            waiting_count: 0,
            unknown_signers: 0,
          },
        ],
        error: null,
        created_at: result.created_at,
        started_at: result.started_at,
        finished_at: result.finished_at,
      });
      // Finished and never sent requests come from the list alone
      expect(source.state.detailRequests.toSorted()).toEqual([
        101, 102, 103, 104, 108, 109, 110, 112, 117,
      ]);

      const approved = await list();

      expect(statesOf(approved)).toEqual({
        1: "company_only",
        2: "missing_buyer",
        3: "missing_both",
        4: "company_only",
        5: "signed",
        6: "not_sent",
        7: "company_only",
        10: "unavailable",
        11: "unchecked",
        12: "company_only",
      });
      expect(approved.signature_counts).toEqual({
        pending: 3,
        broker: 2,
        buyer: 3,
        company: 4,
        signed: 1,
        unchecked: 2,
        all: 10,
      });

      const contracts = bySourceCode(approved);

      expect(contracts[1]).toEqual({
        source_code: 1,
        city: "Cidade Alfa",
        development: "Residencial Alfa",
        identifier: "QD 01 LT 01",
        block: "01",
        lot: "01",
        broker: "Corretor Teste",
        reviewer: "Conferente Teste",
        returned_from: null,
        status: "approved",
        sent_at: "2026-12-01T13:00:00.000Z",
        refreshed_at: null,
        signature: {
          state: "company_only",
          error: null,
          checked_at: expect.stringMatching(ISO),
        },
        approved_at: null,
        integration: {
          state: "integrated",
          checked_at: expect.stringMatching(ISO),
        },
        pendency: null,
      });
      expect(contracts[10].signature).toEqual({
        state: "unavailable",
        error: HTTP_500,
        checked_at: expect.stringMatching(ISO),
      });
      expect(contracts[11].signature).toEqual({
        state: "unchecked",
        error: null,
        checked_at: null,
      });

      expect(statesOf(await list({ status: "approved_with_pending" }))).toEqual(
        { 8: "missing_buyer" },
      );
      expect(statesOf(await list({ status: "pending" }))).toEqual({
        9: "missing_buyer",
      });
    });

    test("Saves, from the same list of requests, whether each contract is in the ERP", async () => {
      await read([
        sourceContract(1),
        sourceContract(2),
        sourceContract(3),
        sourceContract(4, { review: { status: STATUS.approvedWithPending } }),
        // Out of the list of requests
        sourceContract(5),
        sourceContract(6),
        // Not approved: nothing to say of it yet
        sourceContract(7, { review: { status: STATUS.pending } }),
      ]);
      source.setProposals([1, 2, 3, 4, 6, 7].map((id) => sourceProposal(id)));
      source.setIntegrations(1, []);
      source.setIntegrations(2, [
        { number: 9002, state: INTEGRATION.confirmed },
      ]);
      source.setIntegrations(3, [
        { number: 9003, state: INTEGRATION.deleted },
        { number: 9013, state: INTEGRATION.cancelled },
      ]);
      // Sent again after the first one was deleted
      source.setIntegrations(4, [
        { number: 9004, state: INTEGRATION.deleted },
        { number: 9014, state: INTEGRATION.active },
      ]);
      // Without the status the profile reads: not known, and the sweep goes on
      source.setIntegrations(6, [{ number: 9006 }]);
      source.state.requests.length = 0;

      expect((await sweep()).status).toBe("done");

      const approved = bySourceCode(await list());
      const states = Object.fromEntries(
        Object.entries(approved).map(([code, contract]) => [
          code,
          contract.integration.state,
        ]),
      );
      expect(states).toEqual({
        1: "none",
        2: "integrated",
        3: "undone",
        5: "unchecked",
        6: "unchecked",
      });
      expect(approved[1].integration.checked_at).toMatch(ISO);
      expect(approved[5].integration.checked_at).toBeNull();

      const withPending = bySourceCode(
        await list({ status: "approved_with_pending" }),
      );
      expect(withPending[4].integration.state).toBe("integrated");
      const pending = bySourceCode(await list({ status: "pending" }));
      expect(pending[7].integration).toBeNull();

      // Six contracts in pages of two, and nothing else asked for
      expect(
        source.state.requests.filter((asked) => asked === "POST /proposals"),
      ).toHaveLength(3);
      expect(source.state.detailRequests).toEqual([]);
    });

    test("Sees the contract that went to the ERP since the last sweep, and the one that left it", async () => {
      await read([sourceContract(1), sourceContract(2)]);
      source.setProposals([sourceProposal(1), sourceProposal(2)]);
      source.setIntegrations(1, []);
      source.setIntegrations(2, [
        { number: 9002, state: INTEGRATION.confirmed },
      ]);
      await sweep();

      source.setIntegrations(1, [{ number: 9001, state: INTEGRATION.active }]);
      source.setIntegrations(2, [{ number: 9002, state: INTEGRATION.deleted }]);
      await sweep();

      const approved = bySourceCode(await list());
      expect(approved[1].integration.state).toBe("integrated");
      expect(approved[2].integration.state).toBe("undone");
    });

    test("Keeps none of the personal data that comes with the requests", async () => {
      await read([sourceContract(1), sourceContract(2)]);
      openRequests([
        [1, SIGNATURE.waiting, SIGNATURE.signed],
        [2, SIGNATURE.signed, SIGNATURE.signed],
      ]);

      await sweep();

      const saved = await database.query(
        "SELECT * FROM contract_signatures; SELECT * FROM signature_sweeps;",
      );
      const everything = JSON.stringify([
        saved,
        await list(),
        await list({ status: "approved_with_pending" }),
      ]);

      for (const personal of [
        "Cliente 1",
        "example.com",
        "00000000000",
        "0123456789abcdef",
        "Signatário",
        "(82) 9",
      ]) {
        expect(everything).not.toContain(personal);
      }
    });

    test("Reads one request at a time", async () => {
      await read([1, 2, 3, 4, 5, 6].map((id) => sourceContract(id)));
      openRequests(
        [1, 2, 3, 4, 5, 6].map((id) => [
          id,
          SIGNATURE.waiting,
          SIGNATURE.signed,
        ]),
      );
      source.state.detailDelay = 100;

      const result = await sweep();

      expect(result.checked_count).toBe(6);
      expect(source.state.maxDetailsInFlight).toBe(1);
    });

    test("Reads again only the requests that may still lack the broker or the buyer", async () => {
      await read([1, 2, 3, 4].map((id) => sourceContract(id)));
      openRequests([
        [1, SIGNATURE.notFound, SIGNATURE.waiting],
        [2, SIGNATURE.signed, SIGNATURE.signed],
        [3, SIGNATURE.waiting, SIGNATURE.waiting],
        [4, SIGNATURE.signed, SIGNATURE.waiting],
      ]);

      await sweep();

      // The buyer of 1 signs, with the broker still not found; 2 finishes, and 3 is cancelled and sent
      // again, already signed by both
      source.setSignatures(
        101,
        signersOf({ broker: SIGNATURE.notFound, buyer: SIGNATURE.signed }),
      );
      source.setProposals([
        sourceProposal(1, [[101, REQUEST.open]]),
        sourceProposal(2, [[102, REQUEST.done]]),
        sourceProposal(3, [
          [103, REQUEST.dropped],
          [113, REQUEST.open],
        ]),
        sourceProposal(4, [[104, REQUEST.open]]),
      ]);
      source.setSignatures(
        113,
        signersOf({ broker: SIGNATURE.signed, buyer: SIGNATURE.signed }),
      );
      source.state.detailRequests = [];

      const second = await sweep();

      expect(second).toMatchObject({
        status: "done",
        target_count: 3,
        checked_count: 3,
      });
      expect(source.state.detailRequests.toSorted()).toEqual([101, 104, 113]);
      expect(statesOf(await list())).toEqual({
        1: "company_only",
        2: "signed",
        3: "company_only",
        4: "missing_buyer",
      });

      source.state.detailRequests = [];

      const third = await sweep();

      expect(third).toMatchObject({ target_count: 1, checked_count: 1 });
      expect(source.state.detailRequests).toEqual([104]);
    });

    test("Keeps what a request showed before when its detail is refused, with the error next to it", async () => {
      await read([sourceContract(1), sourceContract(2)]);
      openRequests([
        [1, SIGNATURE.waiting, SIGNATURE.waiting],
        [2, SIGNATURE.signed, SIGNATURE.waiting],
      ]);

      await sweep();
      const before = bySourceCode(await list());

      // The same request of 1 fails; 2 got a new request, which fails too
      source.failDetail(101);
      source.setProposals([
        sourceProposal(1, [[101, REQUEST.open]]),
        sourceProposal(2, [
          [102, REQUEST.dropped],
          [202, REQUEST.open],
        ]),
      ]);
      source.failDetail(202);

      const second = await sweep();

      expect(second).toMatchObject({
        status: "done",
        target_count: 2,
        checked_count: 0,
        failed_count: 2,
      });

      const after = bySourceCode(await list());

      expect(after[1].signature).toEqual({
        state: "missing_both",
        error: HTTP_500,
        checked_at: before[1].signature.checked_at,
      });
      expect(after[2].signature).toEqual({
        state: "unavailable",
        error: HTTP_500,
        checked_at: expect.stringMatching(ISO),
      });
      expect(after[2].signature.checked_at).not.toBe(
        before[2].signature.checked_at,
      );
    });

    test("Signs in again when the session expires in the middle", async () => {
      await read([1, 2, 3, 4].map((id) => sourceContract(id)));
      openRequests(
        [1, 2, 3, 4].map((id) => [id, SIGNATURE.waiting, SIGNATURE.signed]),
      );
      let expired = false;
      source.state.onDetail = () => {
        if (!expired) {
          expired = true;
          source.expireSessions();
        }
      };

      const result = await sweep();

      expect(result).toMatchObject({
        status: "done",
        checked_count: 4,
        failed_count: 0,
      });
      expect(source.state.signIns).toBeGreaterThanOrEqual(2);
      expect(source.state.signIns).toBeLessThanOrEqual(3);
    });

    test("Counts a signer the profile does not know as a missing signature", async () => {
      await read([sourceContract(1)]);
      source.setProposals([sourceProposal(1, [[101, REQUEST.open]])]);
      source.setSignatures(
        101,
        signers(
          ["AGENT", "Maybe later"],
          ["BUYER", SIGNATURE.waiting],
          ["STRANGER", SIGNATURE.signed],
        ),
      );

      const result = await sweep();

      expect(result).toMatchObject({ status: "done", unknown_signers: 2 });
      expect(statesOf(await list())).toEqual({ 1: "missing_both" });
    });

    test("Stops after 8 refusals in a row, keeping what it saved", async () => {
      const ids = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
      await read(ids.map((id) => sourceContract(id)));
      openRequests(ids.map((id) => [id, SIGNATURE.waiting, SIGNATURE.signed]));

      for (const id of ids) {
        source.failDetail(100 + id);
      }

      const result = await sweep();

      expect(result).toMatchObject({
        status: "failed",
        target_count: 10,
        checked_count: 0,
        error: {
          name: "SourceError",
          message:
            "O sistema de origem recusou 8 pedidos de assinatura seguidos.",
          action:
            "O que já foi verificado ficou salvo. Tente de novo em alguns minutos.",
        },
      });
      // The other lane may have one request on its way when the eighth refusal comes
      expect(result.failed_count).toBeGreaterThanOrEqual(8);
      expect(result.failed_count).toBeLessThanOrEqual(9);
      expect(source.state.detailRequests).toHaveLength(result.failed_count);

      const { signature_counts: counts } = await list();

      expect(counts.unchecked).toBe(10);
    });

    test("Stops between two requests when the worker shuts down, keeping what it saved", async () => {
      const ids = [1, 2, 3, 4, 5, 6, 7, 8];
      await read(ids.map((id) => sourceContract(id)));
      openRequests(ids.map((id) => [id, SIGNATURE.waiting, SIGNATURE.waiting]));
      source.state.detailDelay = 300;

      const { id } = await orchestrator.requestSignatureSweep();
      await retry(
        async () => {
          const response = await fetch(
            `${orchestrator.origin}/api/v1/signature-sweeps/${id}`,
            await orchestrator.asOperator(),
          );
          const current = await response.json();

          if (current.checked_count < 2) {
            throw new Error("Sweep has not saved two contracts yet");
          }
        },
        { retries: 80, minTimeout: 100, factor: 1 },
      );

      const exitCode = await orchestrator.stopWorker(worker);
      worker = await orchestrator.startWorker();

      expect(exitCode).toBe(0);

      const result = await orchestrator.waitForSignatureSweep(id);

      expect(result).toMatchObject({
        status: "failed",
        error: {
          name: "InterruptedError",
          message:
            "A verificação das assinaturas parou no meio porque o worker foi desligado ou parado.",
          action:
            "O que já foi verificado ficou salvo. Clique em Verificar assinaturas para continuar.",
        },
      });
      expect(result.checked_count).toBeLessThan(8);

      const { signature_counts: counts } = await list();

      expect(counts.broker).toBe(result.checked_count);
    });
  });

  describe("Sweeping the signatures of more than one city", () => {
    const BETA = { id: "20", name: "Cidade Beta" };

    beforeAll(async () => {
      await orchestrator.stopWorker(worker);
      worker = await orchestrator.startWorker({
        env: { SOURCE_CITIES: "10,20:7" },
      });
    });

    afterAll(async () => {
      await orchestrator.stopWorker(worker);
      worker = await orchestrator.startWorker();
    });

    test("Reads the list of requests of each city", async () => {
      await read([
        sourceContract(1),
        sourceContract(2, {
          city: BETA,
          development: { id: 7, name: "Jardim Delta" },
        }),
      ]);
      source.setProposals([
        sourceProposal(1, [[101, REQUEST.open]]),
        sourceProposal(2, [[102, REQUEST.open]], { city: BETA.id }),
        // Of a development the reading leaves out: the sweep has no contract for it
        sourceProposal(3, [[103, REQUEST.open]], { city: BETA.id }),
      ]);
      source.setSignatures(
        101,
        signersOf({ broker: SIGNATURE.waiting, buyer: SIGNATURE.signed }),
      );
      source.setSignatures(
        102,
        signersOf({ broker: SIGNATURE.signed, buyer: SIGNATURE.waiting }),
      );

      const result = await sweep();

      expect(result).toMatchObject({
        status: "done",
        contract_count: 2,
        listed_count: 2,
        target_count: 2,
        cities: [
          {
            code: "10",
            contract_count: 1,
            listed_count: 1,
            target_count: 1,
            checked_count: 1,
            failed_count: 0,
            unknown_signers: 0,
          },
          {
            code: "20",
            contract_count: 1,
            listed_count: 1,
            target_count: 1,
            checked_count: 1,
            failed_count: 0,
            unknown_signers: 0,
          },
        ],
      });
      expect(source.state.signatureCities).toEqual(["10", "20"]);
      expect(source.state.detailRequests.toSorted()).toEqual([101, 102]);
      expect(statesOf(await list())).toEqual({
        1: "company_only",
        2: "missing_buyer",
      });
    });
  });
});
