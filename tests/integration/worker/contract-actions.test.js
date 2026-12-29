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

// The menu takes its own switch besides the one of every write
const WRITES_ON = { SOURCE_WRITES: "on", SOURCE_MENU_WRITES: "on" };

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
    "TRUNCATE readings, contracts, contract_integrations, contract_status_changes, sheet_syncs, signature_sweeps, contract_signatures, contract_pendencies, contract_refreshes, contract_actions, audit_runs, contract_audits, contract_reviews, bot_reviews, review_feedback, bot_attendances, bot_attendance_steps;",
  );
});

function approvedWithPending(id) {
  return sourceContract(id, { review: { status: STATUS.approvedWithPending } });
}

function approved(id) {
  return sourceContract(id, { review: { status: STATUS.approved } });
}

function awaiting(id) {
  return sourceContract(id, { review: { status: STATUS.awaiting } });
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

async function act(sourceCode, action, statusSeen, options = {}) {
  const { id } = await orchestrator.requestContractAction(
    sourceCode,
    action,
    statusSeen,
    options,
  );
  return orchestrator.waitForContractAction(id);
}

// What the page does when a contract's menu opens: the contract is read again, then the menu asked for
async function openMenu(sourceCode) {
  const { id } = await orchestrator.requestContractRefresh(sourceCode);
  expect((await orchestrator.waitForContractRefresh(id)).status).toBe("done");
  const response = await fetch(
    `${orchestrator.origin}/api/v1/contract-actions?source_code=${sourceCode}`,
    await orchestrator.asApprover(),
  );
  expect(response.status).toBe(200);
  return response.json();
}

// The action a finished one asked for after it
async function followUpOf(id) {
  return retry(
    async () => {
      const { rows } = await database.query({
        text: "SELECT id FROM contract_actions WHERE follows_id = $1;",
        values: [id],
      });

      if (rows.length === 0) {
        throw new Error("No action after it yet");
      }

      return orchestrator.waitForContractAction(rows[0].id);
    },
    { retries: 40, minTimeout: 100, factor: 1 },
  );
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
          assignee_name: null,
          then_collect: false,
          follows_id: null,
          followed_by: null,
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

      test("A contract awaiting review, once the broker and the buyer signed", async () => {
        source.setProposals([sourceProposal(1, [[101, REQUEST.open]])]);
        source.setSignatures(
          101,
          signedBy({ broker: SIGNATURE.signed, buyer: SIGNATURE.signed }),
        );
        await read([awaiting(1)]);

        // The signature of a contract on its way is read when its menu opens
        const menu = await openMenu(1);
        expect(menu.signature.state).toBe("company_only");

        const action = await act(1, "approve", "awaiting");

        expect(action).toMatchObject({
          status: "done",
          result: "approved",
          status_before: "awaiting",
          status_after: "approved",
          signature_before: "company_only",
        });
        expect(source.state.writes).toEqual([
          { kind: "approve", codes: [1], byAdmin: true },
        ]);
      });

      test("Refuses when the status changed in the source since the screen showed it", async () => {
        source.setProposals([sourceProposal(1, [[101, REQUEST.done]])]);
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

    describe("Approving with the pendência", () => {
      test("A contract awaiting review: one write, and it reads Approved with pendência after it", async () => {
        await read([awaiting(1)]);

        const action = await act(1, "approve_with_pending", "awaiting");

        expect(action).toMatchObject({
          action: "approve_with_pending",
          status: "done",
          result: "approved_with_pending",
          status_before: "awaiting",
          status_after: "approved_with_pending",
          then_collect: false,
          error: null,
        });
        expect(source.state.writes).toEqual([
          { kind: "approve-with-pending", code: 1 },
        ]);
      });

      test("Sends it to be signed after it, as an action of its own, when asked", async () => {
        source.setProposals([sourceProposal(1)]);
        await read([
          sourceContract(1, { review: { status: STATUS.inReview } }),
        ]);

        const first = await act(1, "approve_with_pending", "in_review", {
          then_collect: true,
        });
        const second = await followUpOf(first.id);

        expect(first).toMatchObject({
          status: "done",
          result: "approved_with_pending",
          then_collect: true,
        });
        // The first one says which came after it, for the screen to follow it
        const response = await fetch(
          `${orchestrator.origin}/api/v1/contract-actions/${first.id}`,
          await orchestrator.asApprover(),
        );
        expect((await response.json()).followed_by).toBe(second.id);
        expect(second).toMatchObject({
          action: "collect_signature",
          status: "done",
          result: "sent",
          follows_id: first.id,
          status_seen: "approved_with_pending",
          signature_before: "not_sent",
          signature_after: "missing_both",
        });
        expect(source.state.writes).toEqual([
          { kind: "approve-with-pending", code: 1 },
          { kind: "start-signing", sale: 1, document: 7001, signers: [1, 2] },
        ]);
      });

      test("Says why when the source does not approve it, and sends nothing to be signed", async () => {
        source.setProposals([sourceProposal(1)]);
        await read([awaiting(1)]);
        source.state.approveWithPendingAnswer = {
          message: "Os dados da conferência precisam ser atualizados.",
        };

        const action = await act(1, "approve_with_pending", "awaiting", {
          then_collect: true,
        });

        expect(action).toMatchObject({
          status: "failed",
          status_after: "awaiting",
          error: {
            name: "SourceError",
            message:
              "O sistema de origem não aprovou o contrato com pendência: Os dados da conferência precisam ser atualizados.",
          },
        });
        const { rows } = await database.query(
          "SELECT count(*)::integer AS count FROM contract_actions;",
        );
        expect(rows[0].count).toBe(1);
        expect(source.state.writes).toEqual([
          { kind: "approve-with-pending", code: 1 },
        ]);
      });
    });

    describe("Directing to an attendant", () => {
      test("Opening the menu reads who may receive it: the attendants, online first", async () => {
        await read([awaiting(1)]);

        const menu = await openMenu(1);

        expect(menu.attendants).toEqual({
          read_at: expect.any(String),
          people: [
            { code: 501, name: "Paula Conferente", online: true },
            { code: 502, name: "Rafael Conferente", online: false },
          ],
        });
        expect(source.state.attendantReads).toEqual([1]);
        expect(JSON.stringify(menu)).not.toContain("example.com");
      });

      test("Gives the contract to the attendant chosen: one write, and it reads In review after it", async () => {
        await read([awaiting(1)]);
        await openMenu(1);

        const action = await act(1, "assign", "awaiting", { assignee: 502 });

        expect(action).toMatchObject({
          status: "done",
          result: "assigned",
          assignee_name: "Rafael Conferente",
          status_before: "awaiting",
          status_after: "in_review",
        });
        expect(source.state.writes).toEqual([
          { kind: "assign", sale: 1, take: true, user: 502 },
        ]);

        const { rows } = await database.query(
          "SELECT reviewer FROM contracts WHERE source_code = 1;",
        );
        expect(rows[0].reviewer).toBe("Rafael Conferente");
      });

      test("Refuses, without writing, when the attendant left the list since the menu read it", async () => {
        await read([awaiting(1)]);
        await openMenu(1);
        source.setAttendants([
          fakeSource.attendant(501, "Paula Conferente", { online: true }),
        ]);

        const action = await act(1, "assign", "awaiting", { assignee: 502 });

        expect(action).toMatchObject({
          status: "refused",
          error: {
            message:
              "O assistente escolhido não está mais na lista do grupo de conferência da cidade.",
          },
        });
        expect(source.state.writes).toEqual([]);
      });
    });

    describe("Cancelling a signature request", () => {
      test("Cancels the request, even one everyone signed, and reads the contract without it after", async () => {
        source.setProposals([
          sourceProposal(1, [[101, REQUEST.open]]),
          sourceProposal(2, [[102, REQUEST.done]]),
        ]);
        source.setSignatures(
          101,
          signedBy({ broker: SIGNATURE.signed, buyer: SIGNATURE.waiting }),
        );
        await read([approved(1), approved(2)]);

        const open = await act(1, "cancel_signature", "approved");
        const signed = await act(2, "cancel_signature", "approved");

        expect(open).toMatchObject({
          status: "done",
          result: "cancelled",
          signature_before: "missing_buyer",
          signature_after: "not_sent",
        });
        expect(signed).toMatchObject({
          status: "done",
          result: "cancelled",
          signature_before: "signed",
          signature_after: "not_sent",
        });
        expect(source.state.writes).toEqual([
          { kind: "cancel-signing", request: 101 },
          { kind: "cancel-signing", request: 102 },
        ]);
      });

      test("Fails, without the source's text, when the request is still there after it", async () => {
        source.setProposals([sourceProposal(1, [[101, REQUEST.open]])]);
        source.setSignatures(
          101,
          signedBy({ broker: SIGNATURE.waiting, buyer: SIGNATURE.waiting }),
        );
        await read([approved(1)]);
        source.state.cancelAnswer =
          "Pedido de fulano@example.com não encontrado";

        const action = await act(1, "cancel_signature", "approved");

        expect(action).toMatchObject({
          status: "failed",
          error: {
            message:
              "O sistema de origem respondeu que cancelou, mas o pedido de assinatura continua lá.",
          },
        });
        expect(JSON.stringify(action)).not.toContain("example.com");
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

      test("Sends every signer the source marks, in the source's order", async () => {
        source.setProposals([sourceProposal(1)]);
        await read([approved(1)]);
        source.setSigners(1, [
          { order: 5, checked: true, email: "anexo@example.com" },
          { order: 2, checked: true, email: "comprador@example.com" },
          { order: 1, checked: true, email: "corretor@example.com" },
          { order: 4, checked: true, email: "vendedora@example.com" },
          { order: 3, checked: true, email: "testemunha@example.com" },
        ]);

        expect(await act(1, "collect_signature", "approved")).toMatchObject({
          status: "done",
          result: "sent",
        });
        expect(source.state.writes).toEqual([
          {
            kind: "start-signing",
            sale: 1,
            document: 7001,
            signers: [1, 2, 3, 4, 5],
          },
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

    test("An action the worker stops in the middle of writes nothing and fails", async () => {
      source.setProposals([sourceProposal(1, [[101, REQUEST.done]])]);
      await read([approvedWithPending(1)]);
      // The chat is read again before the write: slow enough to stop the worker meanwhile
      source.state.chatDelay = 2_000;

      const { id } = await orchestrator.requestContractAction(
        1,
        "approve",
        "approved_with_pending",
      );
      await waitForStatus(id, "running");
      await orchestrator.stopWorker(worker);
      worker = await orchestrator.startWorker({ env: WRITES_ON });

      const action = await orchestrator.waitForContractAction(id);
      expect(action).toMatchObject({
        status: "failed",
        error: {
          name: "InterruptedError",
          message: "A ação parou porque o worker foi desligado ou parado.",
        },
      });
      expect(source.state.writes).toEqual([]);
    });
  });

  describe("With the writes on and the menu off", () => {
    beforeAll(async () => {
      worker = await orchestrator.startWorker({
        env: { SOURCE_WRITES: "on" },
      });
    });

    afterAll(async () => {
      await orchestrator.stopWorker(worker);
    });

    test("Refuses every action of the menu without signing in to the source", async () => {
      source.setProposals([
        sourceProposal(1, [[101, REQUEST.done]]),
        sourceProposal(2),
      ]);
      await read([approvedWithPending(1), approved(2), awaiting(3)]);
      // Opening a menu still reads the contract and who may receive it
      expect((await openMenu(3)).attendants.people).toHaveLength(2);
      source.state.signIns = 0;

      for (const [code, kind, status, options] of [
        [1, "approve", "approved_with_pending"],
        [3, "approve_with_pending", "awaiting"],
        [2, "collect_signature", "approved"],
        [1, "cancel_signature", "approved_with_pending"],
        [3, "assign", "awaiting", { assignee: 501 }],
      ]) {
        expect(await act(code, kind, status, options)).toMatchObject({
          status: "refused",
          result: null,
          status_before: null,
          error: {
            name: "RefusedError",
            message:
              "As ações do menu do contrato estão desligadas neste worker. Nada foi mudado.",
            action: "Nada foi mudado no sistema de origem.",
          },
        });
      }

      expect(source.state.writes).toEqual([]);
      expect(source.state.signingReads).toEqual([]);
      expect(source.state.signIns).toBe(0);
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
        [1, "cancel_signature", "approved_with_pending"],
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
