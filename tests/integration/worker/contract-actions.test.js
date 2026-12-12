import retry from "async-retry";
import database from "#infra/database.js";
import fakeSource from "#tests/fake-source.js";
import orchestrator from "#tests/orchestrator.js";

const {
  STATUS,
  REQUEST,
  SIGNATURE,
  sourceContract,
  sourceProposal,
  signersOf,
} = fakeSource;

// The approval waits 3 seconds for the signatures here, reading them every second
const WRITES_ON = {
  SOURCE_WRITES: "on",
  CONTRACT_ACTION_WAIT_SECONDS: "3",
  CONTRACT_ACTION_CHECK_SECONDS: "1",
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
    "TRUNCATE readings, contracts, contract_status_changes, sheet_syncs, signature_sweeps, contract_signatures, contract_pendencies, contract_refreshes, contract_actions, audit_runs, contract_audits, contract_reviews, bot_reviews, review_feedback;",
  );
});

function approvedWithPending(id) {
  return sourceContract(id, { review: { status: STATUS.approvedWithPending } });
}

function approved(id) {
  return sourceContract(id, { review: { status: STATUS.approved } });
}

// The contracts as a reading and a signature sweep see them, then only what the action does is kept
async function read(contracts) {
  source.setContracts(contracts);
  const { id } = await orchestrator.requestReading();
  expect((await orchestrator.waitForReading(id)).status).toBe("done");
  const sweep = await orchestrator.requestSignatureSweep();
  expect((await orchestrator.waitForSignatureSweep(sweep.id)).status).toBe(
    "done",
  );
  source.state.writes.length = 0;
  source.state.signingReads.length = 0;
  source.state.signIns = 0;
}

async function act(sourceCode, action, statusSeen) {
  const { id } = await orchestrator.requestContractAction(
    sourceCode,
    action,
    statusSeen,
  );
  return orchestrator.waitForContractAction(id);
}

async function waitForStatus(id, status) {
  await retry(
    async () => {
      const { rows } = await database.query({
        text: "SELECT status FROM contract_actions WHERE id = $1;",
        values: [id],
      });

      if (rows[0].status !== status) {
        throw new Error(`Action is ${rows[0].status}`);
      }
    },
    { retries: 80, minTimeout: 100, factor: 1 },
  );
}

function signedBy({ broker, buyer }) {
  return signersOf({ broker, buyer });
}

describe("Worker process", () => {
  describe("Changing contracts in the source system", () => {
    beforeAll(async () => {
      worker = await orchestrator.startWorker({ env: WRITES_ON });
    });

    afterAll(async () => {
      await orchestrator.stopWorker(worker);
    });

    describe("Approving", () => {
      test("A contract the broker and the buyer signed: one write, and it reads Approved after it", async () => {
        source.setProposals([sourceProposal(1, [[101, REQUEST.open]])]);
        source.setSignatures(
          101,
          signedBy({ broker: SIGNATURE.signed, buyer: SIGNATURE.signed }),
        );
        await read([approvedWithPending(1)]);

        const action = await act(1, "approve", "approved_with_pending");

        expect(action).toEqual({
          id: action.id,
          source_code: 1,
          action: "approve",
          status: "done",
          result: "approved",
          status_seen: "approved_with_pending",
          status_before: "approved_with_pending",
          status_after: "approved",
          signature_before: "company_only",
          signature_after: "company_only",
          error: null,
          created_at: expect.any(String),
          started_at: expect.any(String),
          finished_at: expect.any(String),
        });
        expect(source.state.writes).toEqual([
          { kind: "approve", codes: [1], byAdmin: true },
        ]);

        const { rows } = await database.query(
          "SELECT status FROM contracts WHERE source_code = 1;",
        );
        expect(rows[0].status).toBe("approved");
      });

      test("Waits for the signatures, and approves when they come in time", async () => {
        source.setProposals([sourceProposal(1, [[101, REQUEST.open]])]);
        source.setSignatures(
          101,
          signedBy({ broker: SIGNATURE.signed, buyer: SIGNATURE.waiting }),
        );
        await read([approvedWithPending(1)]);

        const { id } = await orchestrator.requestContractAction(
          1,
          "approve",
          "approved_with_pending",
        );
        await waitForStatus(id, "waiting");
        expect(source.state.writes).toEqual([]);

        source.setSignatures(
          101,
          signedBy({ broker: SIGNATURE.signed, buyer: SIGNATURE.signed }),
        );
        const action = await orchestrator.waitForContractAction(id);

        expect(action).toMatchObject({
          status: "done",
          result: "approved",
          signature_before: "missing_buyer",
          status_after: "approved",
        });
        expect(source.state.writes).toHaveLength(1);
      });

      test("Without the signatures in the wait, leaves the contract as it was and writes nothing", async () => {
        source.setProposals([sourceProposal(1, [[101, REQUEST.open]])]);
        source.setSignatures(
          101,
          signedBy({ broker: SIGNATURE.signed, buyer: SIGNATURE.waiting }),
        );
        await read([approvedWithPending(1)]);

        const action = await act(1, "approve", "approved_with_pending");

        expect(action).toMatchObject({
          status: "done",
          result: "kept",
          status_before: "approved_with_pending",
          status_after: "approved_with_pending",
          signature_before: "missing_buyer",
          signature_after: "missing_buyer",
          error: null,
        });
        expect(source.state.writes).toEqual([]);
      });

      test("Refuses when the status changed in the source since the screen showed it", async () => {
        await read([approvedWithPending(1)]);
        source.setContracts([
          sourceContract(1, { review: { status: STATUS.pending } }),
        ]);

        const action = await act(1, "approve", "approved_with_pending");

        expect(action).toMatchObject({
          status: "refused",
          result: null,
          status_before: "pending",
          error: {
            name: "RefusedError",
            message:
              "O status do contrato mudou desde que a tela foi aberta: era Aprovado com pendência, agora é Com pendência.",
            action: "Nada foi mudado no sistema de origem.",
          },
        });
        expect(source.state.writes).toEqual([]);
      });

      test("Says why when the source does not approve", async () => {
        source.setProposals([sourceProposal(1, [[101, REQUEST.done]])]);
        await read([approvedWithPending(1)]);
        source.state.approveAnswer = {
          message: "Os dados da conferência precisam ser atualizados.",
        };

        const action = await act(1, "approve", "approved_with_pending");

        expect(action).toMatchObject({
          status: "failed",
          status_after: "approved_with_pending",
          error: {
            name: "SourceError",
            message:
              "O sistema de origem não aprovou o contrato: Os dados da conferência precisam ser atualizados.",
            action: "Confira o contrato no sistema de origem.",
          },
        });
        expect(source.state.writes).toHaveLength(1);
      });

      test("Never writes twice, even when the write got no answer, and reads whether it went through", async () => {
        source.setProposals([sourceProposal(1, [[101, REQUEST.done]])]);
        await read([approvedWithPending(1)]);
        source.state.dropWriteAnswer = true;

        const action = await act(1, "approve", "approved_with_pending");

        expect(action).toMatchObject({
          status: "done",
          result: "approved",
          status_after: "approved",
        });
        expect(source.state.writes).toHaveLength(1);
      });

      test("Fails when the source says it approved but the contract did not change", async () => {
        source.setProposals([sourceProposal(1, [[101, REQUEST.done]])]);
        await read([approvedWithPending(1)]);
        source.state.approveChangesStatus = false;

        const action = await act(1, "approve", "approved_with_pending");

        expect(action).toMatchObject({
          status: "failed",
          status_after: "approved_with_pending",
          error: {
            message:
              "O sistema de origem respondeu que aprovou, mas o contrato aparece como Aprovado com pendência.",
          },
        });
        expect(source.state.writes).toHaveLength(1);
      });
    });

    describe("Sending to be signed", () => {
      test("Sends the one document that can be signed, to the signers the source marks", async () => {
        source.setProposals([sourceProposal(1)]);
        await read([approved(1)]);

        const action = await act(1, "collect_signature", "approved");

        expect(action).toMatchObject({
          status: "done",
          result: "sent",
          status_before: "approved",
          status_after: "approved",
          signature_before: "not_sent",
          signature_after: "missing_both",
          error: null,
        });
        expect(source.state.signingReads).toEqual(["sale 1", "signers 1 7001"]);
        expect(source.state.writes).toEqual([
          { kind: "start-signing", sale: 1, document: 7001, signers: [1, 2] },
        ]);
      });

      test("Takes an OK that comes as a JSON string", async () => {
        source.setProposals([sourceProposal(1)]);
        await read([approved(1)]);
        source.state.startAnswerAsJson = true;

        expect(await act(1, "collect_signature", "approved")).toMatchObject({
          status: "done",
          result: "sent",
        });
        expect(source.state.writes).toHaveLength(1);
      });

      test("Fails on a sale in another format, before any write", async () => {
        source.setProposals([sourceProposal(1)]);
        await read([approved(1)]);
        source.setDocuments(1, [{ id: 1, digitalSignature: "sim" }]);

        expect(await act(1, "collect_signature", "approved")).toMatchObject({
          status: "failed",
          error: {
            name: "SourceError",
            message:
              "O sistema de origem respondeu num formato inesperado (campos: 0.signable).",
          },
        });
        expect(source.state.writes).toEqual([]);
      });

      test("Refuses when a signer the source marks has no e-mail", async () => {
        source.setProposals([sourceProposal(1)]);
        await read([approved(1)]);
        source.setSigners(1, [
          { order: 1, checked: true, email: "corretor@example.com" },
          { order: 2, checked: true, email: "" },
        ]);

        const action = await act(1, "collect_signature", "approved");

        expect(action).toMatchObject({
          status: "refused",
          error: {
            message:
              "Um signatário marcado está sem e-mail válido no cadastro: corrija no sistema de origem.",
          },
        });
        expect(source.state.writes).toEqual([]);
      });

      test("Refuses when no document of the sale can be signed, or more than one", async () => {
        source.setProposals([sourceProposal(1)]);
        await read([approved(1)]);
        source.setDocuments(1, [{ id: 1, digitalSignature: false }]);

        expect(await act(1, "collect_signature", "approved")).toMatchObject({
          status: "refused",
          error: {
            message: "Nenhum documento da venda aceita assinatura digital.",
          },
        });

        source.setDocuments(1, [
          { id: 1, digitalSignature: true },
          { id: 2, digitalSignature: true },
        ]);

        expect(await act(1, "collect_signature", "approved")).toMatchObject({
          status: "refused",
          error: {
            message:
              "A venda tem mais de um documento para assinar: mande pelo sistema de origem.",
          },
        });
        expect(source.state.writes).toEqual([]);
      });

      test("Fails, without the source's text, when the request is not confirmed", async () => {
        source.setProposals([sourceProposal(1)]);
        await read([approved(1)]);
        source.state.startAnswer =
          "E-mail do signatário fulano@example.com inválido";

        const action = await act(1, "collect_signature", "approved");

        expect(action).toMatchObject({
          status: "failed",
          signature_after: "not_sent",
          error: {
            message:
              "O sistema de origem não confirmou o pedido de assinatura.",
          },
        });
        expect(JSON.stringify(action)).not.toContain("example.com");
        expect(source.state.writes).toHaveLength(1);
      });
    });

    test("Keeps the signers' names and e-mails and the attendant's record out of the log", () => {
      const output = worker.readOutput();

      for (const secret of [
        "Signatário",
        "example.com",
        "0123456789abcdef",
        "Cliente 1",
      ]) {
        expect(output).not.toContain(secret);
      }
    });

    test("An approval waiting for the signatures when the worker stops writes nothing and fails", async () => {
      source.setProposals([sourceProposal(1, [[101, REQUEST.open]])]);
      source.setSignatures(
        101,
        signedBy({ broker: SIGNATURE.waiting, buyer: SIGNATURE.waiting }),
      );
      await read([approvedWithPending(1)]);

      const { id } = await orchestrator.requestContractAction(
        1,
        "approve",
        "approved_with_pending",
      );
      await waitForStatus(id, "waiting");
      await orchestrator.stopWorker(worker);
      worker = await orchestrator.startWorker({ env: WRITES_ON });

      const action = await orchestrator.waitForContractAction(id);
      expect(action).toMatchObject({
        status: "failed",
        error: {
          name: "InterruptedError",
          message: "A ação parou porque o worker foi desligado.",
        },
      });
      expect(source.state.writes).toEqual([]);
    });
  });

  describe("With the writes off, as in production", () => {
    beforeAll(async () => {
      worker = await orchestrator.startWorker();
    });

    afterAll(async () => {
      await orchestrator.stopWorker(worker);
    });

    test("Refuses every action without signing in to the source", async () => {
      source.setProposals([
        sourceProposal(1, [[101, REQUEST.done]]),
        sourceProposal(2),
      ]);
      await read([approvedWithPending(1), approved(2)]);

      for (const [code, kind, status] of [
        [1, "approve", "approved_with_pending"],
        [2, "collect_signature", "approved"],
      ]) {
        expect(await act(code, kind, status)).toMatchObject({
          status: "refused",
          result: null,
          status_before: null,
          error: {
            name: "RefusedError",
            message:
              "A escrita no sistema de origem está desligada neste worker. Nada foi mudado.",
            action: "Nada foi mudado no sistema de origem.",
          },
        });
      }

      expect(source.state.writes).toEqual([]);
      expect(source.state.signingReads).toEqual([]);
      expect(source.state.signIns).toBe(0);
    });
  });
});
