import retry from "async-retry";
import database from "#infra/database.js";
import fakeSource from "#tests/fake-source.js";
import orchestrator from "#tests/orchestrator.js";

const {
  STATUS,
  AUTHOR,
  REQUEST_STATE,
  sourceContract,
  chatText,
  correctionRequest,
  requestStatusChange,
  robotState,
  robotRequest,
} = fakeSource;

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

async function pendencies(status = "pending") {
  const response = await fetch(
    `${orchestrator.origin}/api/v1/contracts?status=${status}&signature=all`,
    await orchestrator.asOperator(),
  );
  expect(response.status).toBe(200);
  const body = await response.json();

  return Object.fromEntries(
    body.contracts.map((contract) => [contract.source_code, contract.pendency]),
  );
}

describe("Worker process", () => {
  describe("Reading the chat of the contracts with a pendência", () => {
    test("Keeps what is still open: the automatic reviewer's latest state and the people's open requests", async () => {
      source.setChat(1, [
        robotRequest(101, "2026-12-01T09:00:00.000", {
          field: "Documents › Address",
        }),
        robotState(102, "2026-12-01T09:00:05.000", {
          missing: ["An item of an older round"],
        }),
        robotRequest(103, "2026-12-02T09:00:00.000", {
          field: "Documents › Address",
        }),
        robotState(104, "2026-12-02T09:00:05.000", {
          missing: ["Proof of address", "Marriage certificate of Joana Prado"],
          fix: [
            "E-mail joana.prado@example.com is invalid",
            "Phone (82) 99999-0001 has no area code",
          ],
          signers: ["Joana Secreta Prado [BUYER]", "Corretor Teste [AGENT]"],
          client: "Joana Secreta Prado",
        }),
        chatText(105, "2026-12-02T11:00:00.000", {
          body: "Pedi o comprovante para a Joana, CPF 000.000.000-00",
        }),
        correctionRequest(106, "2026-12-02T12:00:00.000", {
          field: "Address › Postal code",
          note: "CEP DIFERENTE DO COMPROVANTE",
        }),
        chatText(107, "2026-12-02T15:30:00.000", { body: "Corrigido!" }),
      ]);
      // Out of order on purpose: the client sorts the chat by time
      source.setChat(2, [
        correctionRequest(201, "2026-12-01T10:00:00.000", {
          field: "Personal data › Name",
        }),
        requestStatusChange(202, "2026-12-01T11:00:00.000", {
          requestId: 201,
          state: REQUEST_STATE.resolved,
        }),
        correctionRequest(208, "2026-12-02T09:00:00.000", {
          field: "Contacts › References",
        }),
        correctionRequest(203, "2026-12-01T10:01:00.000", {
          field: "Address › Postal code",
        }),
        requestStatusChange(204, "2026-12-01T12:00:00.000", {
          requestId: 203,
          state: REQUEST_STATE.inProgress,
        }),
        correctionRequest(205, "2026-12-01T10:02:00.000", {
          field: "Personal data › Marital status",
        }),
        requestStatusChange(206, "2026-12-01T12:30:00.000", {
          requestId: 205,
          state: REQUEST_STATE.cancelled,
          role: AUTHOR.admin,
          name: "Conferente Teste",
        }),
        correctionRequest(207, "2026-12-01T10:03:00.000", {
          field: "Contacts › References",
        }),
        correctionRequest(209, "2026-12-01T10:04:00.000", {
          field: "Personal data › ID",
        }),
        requestStatusChange(210, "2026-12-01T13:00:00.000", {
          requestId: 209,
          state: REQUEST_STATE.resolved,
        }),
        correctionRequest(211, "2026-12-02T09:30:00.000", {
          field: "Personal data › ID",
        }),
      ]);
      source.setChat(5, [
        robotState(501, "2026-12-02T08:00:00.000", {
          clear: true,
          signers: ["Maria Compradora [BUYER]"],
        }),
      ]);

      const reading = await read([
        pending(1, { client: "Joana Secreta Prado" }),
        sourceContract(2, { review: { status: STATUS.approvedWithPending } }),
        pending(3),
        sourceContract(4),
        pending(5),
      ]);

      expect(reading).toMatchObject({
        chat_total: 4,
        chat_read: 4,
        chat_failed: 0,
        chat_error: null,
      });
      expect(Date.parse(reading.chat_finished_at)).toBeGreaterThanOrEqual(
        Date.parse(reading.finished_at),
      );
      // Only the contracts with a pendência, in the order of their codes
      expect(source.state.chatRequests).toEqual([1, 2, 3, 5]);

      const withPendency = await pendencies("pending");
      // The state message of 12-02, 09:00:05 in Brasília
      const stated = "2026-12-02T12:00:05.000Z";

      expect(withPendency[1]).toEqual({
        items: [
          {
            kind: "missing",
            text: "Proof of address",
            from: "automatic",
            at: stated,
          },
          {
            kind: "missing",
            text: "Marriage certificate of [nome]",
            from: "automatic",
            at: stated,
          },
          {
            kind: "fix",
            text: "E-mail [e-mail] is invalid",
            from: "automatic",
            at: stated,
          },
          {
            kind: "fix",
            text: "Phone [número] has no area code",
            from: "automatic",
            at: stated,
          },
          { kind: "signature", role: "buyer", from: "automatic", at: stated },
          { kind: "signature", role: "broker", from: "automatic", at: stated },
          {
            kind: "request",
            field: "Address › Postal code",
            description: "CEP DIFERENTE DO COMPROVANTE",
            status: "open",
            from: "admin",
            at: "2026-12-02T15:00:00.000Z",
          },
        ],
        automatic: { at: stated, clear: false },
        last_message: { from: "broker", at: "2026-12-02T18:30:00.000Z" },
        read_at: expect.any(String),
        error: null,
        checked_at: expect.any(String),
      });
      expect(withPendency[3]).toMatchObject({
        items: [],
        automatic: null,
        last_message: null,
        error: null,
      });
      expect(withPendency[5]).toMatchObject({
        items: [
          {
            kind: "signature",
            role: "buyer",
            from: "automatic",
            at: "2026-12-02T11:00:00.000Z",
          },
        ],
        automatic: { at: "2026-12-02T11:00:00.000Z", clear: true },
      });

      const approvedWithPendency = await pendencies("approved_with_pending");

      expect(approvedWithPendency[2]).toMatchObject({
        items: [
          {
            kind: "request",
            field: "Address › Postal code",
            description: "ENVIAR O DOCUMENTO DE NOVO",
            status: "in_progress",
            from: "admin",
            at: "2026-12-01T13:01:00.000Z",
          },
          {
            kind: "request",
            field: "Contacts › References",
            status: "open",
            from: "admin",
            at: "2026-12-02T12:00:00.000Z",
          },
          {
            kind: "request",
            field: "Personal data › ID",
            status: "open",
            from: "admin",
            at: "2026-12-02T12:30:00.000Z",
          },
        ],
        automatic: null,
        last_message: { from: "admin", at: "2026-12-02T12:30:00.000Z" },
      });

      const approved = await fetch(
        `${orchestrator.origin}/api/v1/contracts?status=approved&signature=all`,
        await orchestrator.asOperator(),
      ).then((response) => response.json());

      expect(approved.contracts).toEqual([
        expect.objectContaining({ source_code: 4, pendency: null }),
      ]);
    });

    test("Keeps none of the chat's personal data", async () => {
      source.setChat(1, [
        robotState(101, "2026-12-02T09:00:00.000", {
          missing: ["Marriage certificate of Joana Prado"],
          fix: ["E-mail joana.prado@example.com is invalid"],
          signers: ["Joana Secreta Prado [BUYER]"],
          client: "Joana Secreta Prado",
        }),
        correctionRequest(102, "2026-12-02T10:00:00.000", {
          field: "Personal data › Name",
          note: "JOANA SECRETA PRADO: ENVIAR RG 1234567, CPF 000.000.000-00, NASCIDA EM 04/05/1980, EMAIL joana@example.com, TEL (82) 99999-0001",
        }),
        // Only a date, or only the client's name, says nothing once masked
        correctionRequest(104, "2026-12-02T10:01:00.000", {
          field: "Personal data › Birth date",
          note: "04/05/1980",
        }),
        correctionRequest(105, "2026-12-02T10:02:00.000", {
          field: "Personal data › Spouse",
          note: "Joana Prado",
        }),
        chatText(103, "2026-12-02T11:00:00.000", {
          body: "Joana mandou o RG 1234567 e o e-mail joana@example.com",
        }),
      ]);

      await read([pending(1, { client: "Joana Secreta Prado" })]);

      const saved = await database.query(
        "SELECT items::text, automatic::text, last_message::text FROM contract_pendencies;",
      );
      const text = JSON.stringify(saved.rows);

      expect(saved.rows).toHaveLength(1);
      expect(
        JSON.parse(saved.rows[0].items)
          .filter((item) => item.kind === "request")
          .map(({ field, description }) => ({ field, description })),
      ).toEqual([
        {
          field: "Personal data › Name",
          description:
            "[nome]: ENVIAR RG [número], CPF [número], NASCIDA EM [número], EMAIL [e-mail], TEL [número]",
        },
        { field: "Personal data › Birth date", description: null },
        { field: "Personal data › Spouse", description: null },
      ]);

      for (const personal of [
        "Joana",
        "Secreta",
        "Prado",
        "example.com",
        "1234567",
        "000.000",
        "99999",
        "1980",
        "Cliente Secreto",
        "Corretor Teste",
        "Conferente Teste",
        "Robo Revisor",
        "Hello",
      ]) {
        expect(text).not.toContain(personal);
      }
    });

    test("Keeps what a chat showed before when it is refused, with the error next to it", async () => {
      source.setChat(1, [
        correctionRequest(101, "2026-12-01T10:00:00.000", {
          field: "Address › Postal code",
        }),
      ]);
      await read([pending(1), pending(2)]);
      const before = (await pendencies())[1];

      source.failChat(1);
      const reading = await read([pending(1), pending(2)]);

      expect(reading).toMatchObject({
        chat_total: 2,
        chat_read: 1,
        chat_failed: 1,
        chat_error: null,
      });
      // Its city counts the same, for the accounts that see some cities
      expect(reading.cities).toMatchObject([
        { code: "10", chat_total: 2, chat_read: 1, chat_failed: 1 },
      ]);

      const after = (await pendencies())[1];

      expect(after).toEqual({
        ...before,
        error: "O sistema de origem recusou a consulta do chat (HTTP 500).",
        checked_at: after.checked_at,
      });
      expect(Date.parse(after.checked_at)).toBeGreaterThan(
        Date.parse(before.checked_at),
      );
    });

    test("Signs in again when the session expires in the middle", async () => {
      let expired = false;
      source.state.onChat = () => {
        if (!expired) {
          expired = true;
          source.expireSessions();
        }
      };

      const reading = await read([pending(1), pending(2)]);

      expect(reading).toMatchObject({ chat_read: 2, chat_failed: 0 });
      expect(source.state.signIns).toBe(2);
      expect(source.state.chatRequests).toEqual([1, 2]);
    });

    test("Stops after 8 refusals in a row, keeping what it saved", async () => {
      const ids = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

      for (const id of ids) {
        source.failChat(id);
      }

      const reading = await read(ids.map((id) => pending(id)));

      expect(reading).toMatchObject({
        status: "done",
        contract_count: 10,
        chat_total: 10,
        chat_read: 0,
        chat_failed: 8,
        chat_error: {
          name: "SourceError",
          message: "O sistema de origem recusou 8 consultas de chat seguidas.",
          action:
            "O que já foi lido ficou salvo. Clique em Ler agora daqui a alguns minutos.",
        },
      });
      expect(source.state.chatRequests).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

      const withPendency = await pendencies();

      expect(withPendency[1]).toMatchObject({
        items: null,
        read_at: null,
        error: "O sistema de origem recusou a consulta do chat (HTTP 500).",
      });
      expect(withPendency[9]).toMatchObject({
        items: null,
        error: null,
        checked_at: null,
      });
    });

    test("Stops between two chats when the worker shuts down, keeping what it saved", async () => {
      const ids = [1, 2, 3, 4, 5, 6, 7, 8];
      source.setContracts(ids.map((id) => pending(id)));
      source.state.chatDelay = 300;

      const { id } = await orchestrator.requestReading();
      await retry(
        async () => {
          const response = await fetch(
            `${orchestrator.origin}/api/v1/readings/${id}`,
            await orchestrator.asOperator(),
          );
          const current = await response.json();

          if (current.chat_read < 2) {
            throw new Error("Reading has not read two chats yet");
          }
        },
        { retries: 80, minTimeout: 100, factor: 1 },
      );

      const exitCode = await orchestrator.stopWorker(worker);
      worker = await orchestrator.startWorker();

      expect(exitCode).toBe(0);

      const reading = await orchestrator.waitForReading(id);

      expect(reading).toMatchObject({
        status: "done",
        chat_total: 8,
        chat_error: {
          name: "InterruptedError",
          message:
            "A leitura do chat dos contratos com pendência parou no meio porque o worker foi desligado ou parado.",
          action:
            "O que já foi lido ficou salvo. Clique em Ler agora para ler os chats de novo.",
        },
      });
      expect(reading.chat_read).toBeLessThan(8);

      const withPendency = await pendencies();
      const read = ids.filter((code) => withPendency[code].items !== null);

      expect(read).toHaveLength(reading.chat_read);
    });

    test("Leaves out a chat read in the last 2 hours with the same status, but not at night", async () => {
      // A worker with the rule of production on
      await orchestrator.stopWorker(worker);
      worker = await orchestrator.startWorker({
        env: { CHAT_KEPT_MINUTES: "120" },
      });

      await read([pending(1), pending(2), pending(3)]);
      expect(source.state.chatRequests).toEqual([1, 2, 3]);

      // 2 changes status, the chat of 3 was read 3 hours ago and 4 comes in
      await database.query(`
        UPDATE contract_pendencies SET read_at = now() - interval '3 hours'
        WHERE contract_id = (SELECT id FROM contracts WHERE source_code = 3);
      `);
      source.state.chatRequests.length = 0;
      const reading = await read([
        pending(1),
        sourceContract(2, { review: { status: STATUS.approvedWithPending } }),
        pending(3),
        pending(4),
      ]);

      expect(source.state.chatRequests).toEqual([2, 3, 4]);
      expect(reading).toMatchObject({
        chat_total: 3,
        chat_read: 3,
        chat_failed: 0,
        chat_error: null,
      });
      expect(reading.cities).toMatchObject([
        { code: "10", chat_total: 3, chat_read: 3 },
      ]);
      expect(worker.readOutput()).toContain(
        "3 chats read, 0 refused, 1 left as read in the last 120 minutes with the same status",
      );
      // What the chat of 1 showed stays
      expect((await pendencies())[1]).toMatchObject({ error: null });

      // The nightly reading does not go by when the chat was last read
      source.state.chatRequests.length = 0;
      const before = new Date();
      await orchestrator.sendNightlyJob();
      const nightly = await retry(async () => {
        const { rows } = await database.query({
          text: "SELECT id FROM readings WHERE created_at > $1 ORDER BY created_at DESC LIMIT 1;",
          values: [before],
        });

        if (rows.length === 0) {
          throw new Error("No nightly reading yet");
        }

        return orchestrator.waitForReading(rows[0].id);
      }, orchestrator.waitingFor(30));

      expect(nightly.chat_read).toBe(nightly.chat_total);
      expect(source.state.chatRequests).toEqual(
        expect.arrayContaining([1, 2, 3, 4]),
      );

      await orchestrator.stopWorker(worker);
      worker = await orchestrator.startWorker();
    });
  });
});
