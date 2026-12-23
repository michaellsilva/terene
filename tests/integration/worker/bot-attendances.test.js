import retry from "async-retry";
import database from "#infra/database.js";
import fakeSource from "#tests/fake-source.js";
import orchestrator from "#tests/orchestrator.js";
import seed from "#tests/seed.js";

const {
  STATUS,
  REQUEST,
  SIGNATURE,
  NOTICE,
  notice,
  sourceContract,
  sourceProposal,
  sourcePerson,
  signersOf,
} = fakeSource;

// The bell beats every second here, instead of every minute
const BELL = { SOURCE_WRITES: "on", BOT_BELL_SECONDS: "1" };
const OPENING = "Olá! Iniciei a conferência deste contrato.";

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
    "TRUNCATE readings, contracts, contract_integrations, contract_status_changes, sheet_syncs, signature_sweeps, contract_signatures, contract_pendencies, contract_refreshes, contract_actions, audit_runs, contract_audits, contract_reviews, bot_reviews, review_feedback, document_kinds, bot_attendances, bot_attendance_steps, bot_bell;",
  );
});

function awaiting(id) {
  return sourceContract(id, { review: { status: STATUS.awaiting } });
}

// The contracts as a reading and a signature sweep see them, then only what the bot does is kept
async function read(contracts) {
  source.setContracts(contracts);
  const { id } = await orchestrator.requestReading();
  expect((await orchestrator.waitForReading(id)).status).toBe("done");
  const sweep = await orchestrator.requestSignatureSweep();
  expect((await orchestrator.waitForSignatureSweep(sweep.id)).status).toBe(
    "done",
  );
  source.state.writes.length = 0;
  source.state.chatRequests.length = 0;
}

async function handOver(sourceCode) {
  const response = await fetch(
    `${orchestrator.origin}/api/v1/bot-attendances`,
    await orchestrator.asWritingAdministrator({
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source_code: sourceCode }),
    }),
  );
  expect(response.status).toBe(201);
  return response.json();
}

async function find(id) {
  const response = await fetch(
    `${orchestrator.origin}/api/v1/bot-attendances/${id}`,
    await orchestrator.asWritingAdministrator(),
  );
  expect(response.status).toBe(200);
  return response.json();
}

async function decide(id, body) {
  const response = await fetch(
    `${orchestrator.origin}/api/v1/bot-attendances/${id}/decisions`,
    await orchestrator.asWritingAdministrator({
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
  const answer = await response.json();
  // With the answer, to show why when it is refused
  expect({ status: response.status, answer }).toMatchObject({ status: 200 });
  return answer;
}

// The attendance once it reaches what the test waits for
async function until(id, reached, what) {
  return retry(
    async () => {
      const attendance = await find(id);

      if (!reached(attendance)) {
        throw new Error(
          `Waiting for ${what}: ${JSON.stringify(attendance.steps.map(({ kind, status }) => `${kind} ${status}`))}`,
        );
      }

      return attendance;
    },
    { retries: 150, minTimeout: 200, factor: 1 },
  );
}

const lastStep = (attendance) => attendance.steps.at(-1);

// The step that waits for a person's go-ahead
async function waitingFor(id, kind) {
  return until(
    id,
    (attendance) =>
      lastStep(attendance)?.kind === kind &&
      lastStep(attendance).status === "waiting",
    `${kind} to wait for the go-ahead`,
  );
}

async function goAhead(id, kind, extra = {}) {
  const attendance = await waitingFor(id, kind);
  return decide(id, {
    decision: "go",
    step_id: lastStep(attendance).id,
    ...extra,
  });
}

async function ended(id) {
  return until(id, (attendance) => attendance.status !== "open", "the end");
}

async function held(id, hold) {
  return until(
    id,
    (attendance) => attendance.hold === hold,
    `the bot to stop for "${hold}"`,
  );
}

function writes() {
  return source.state.writes.map((write) =>
    write.kind === "chat" ? `chat: ${write.body}` : write.kind,
  );
}

function signedBoth() {
  return signersOf({ broker: SIGNATURE.signed, buyer: SIGNATURE.signed });
}

describe("The review bot attending a contract", () => {
  describe("With the source system's writes on", () => {
    beforeAll(async () => {
      worker = await orchestrator.startWorker({ env: BELL });
    });

    afterAll(async () => {
      await orchestrator.stopWorker(worker);
    });

    test("Takes it, tells the broker, integrates it, checks it, sends it to be signed and approves it once both sign, each write after a go-ahead", async () => {
      await read([awaiting(1)]);
      source.setProposals([sourceProposal(1)]);
      source.setIntegrations(1, []);
      source.setPeople([sourcePerson(1)]);
      source.addNotification(notice(7, { kind: NOTICE.credit }));

      const asked = await handOver(1);
      expect(asked).toMatchObject({
        status: "open",
        source_code: 1,
        block: "01",
        lot: "01",
        broker: "Corretor Teste",
        steps: [expect.objectContaining({ kind: "take", status: "queued" })],
      });
      const { id } = asked;

      // Taken for the robot's account: in review with its name, not in the ERP yet
      let attendance = await waitingFor(id, "announce");
      expect(attendance.steps[0]).toMatchObject({
        kind: "take",
        status: "done",
        result: {
          status_after: "in_review",
          integrated: false,
          integrates: true,
          why_not: null,
        },
      });
      expect(attendance).toMatchObject({
        contract_status: "in_review",
        reviewer: "Robô de Testes",
        integrated: false,
        integrates: true,
        options: ["go", "skip", "release", "stop"],
      });
      expect(lastStep(attendance).text).toBe(
        "Olá! Iniciei a conferência deste contrato. Assim que terminar, aviso aqui o resultado.",
      );
      expect(writes()).toEqual(["take"]);

      // The person changes the message before it goes
      await goAhead(id, "announce", { text: `  ${OPENING}  ` });
      await goAhead(id, "integrate");

      // Checked by itself after the integration: nothing to fix, only the signature is missing
      attendance = await waitingFor(id, "collect");
      expect(
        attendance.steps.map(({ kind, status }) => [kind, status]),
      ).toEqual([
        ["take", "done"],
        ["announce", "done"],
        ["integrate", "done"],
        ["review", "done"],
        ["collect", "waiting"],
      ]);
      expect(attendance).toMatchObject({
        verdict: "signature",
        reasons: [{ kind: "signature", state: "not_sent" }],
        integrated: true,
      });
      expect(writes()).toEqual(["take", `chat: ${OPENING}`, "integrate"]);

      await goAhead(id, "collect");
      await goAhead(id, "notify_sent");
      attendance = await until(
        id,
        (current) =>
          lastStep(current).kind === "wait_signatures" &&
          lastStep(current).status === "running",
        "the wait for the signatures",
      );
      expect(attendance.signature_state).toBe("missing_both");
      expect(
        new Date(lastStep(attendance).due_at) -
          new Date(attendance.steps[4].finished_at),
      ).toBeGreaterThan(9 * 60_000);

      // While it waits, the bot reads the notifications of its account, not the contract
      const readsBefore = source.state.notificationReads;
      const chatsBefore = source.state.chatRequests.length;
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      expect(source.state.notificationReads - readsBefore).toBeGreaterThan(0);
      expect(source.state.notificationReads - readsBefore).toBeLessThan(5);
      expect(source.state.chatRequests.length).toBe(chatsBefore);

      // Both sign, and the source system tells the account
      source.setSignatures(9001, signedBoth());
      source.addNotification(notice(8, { contract: 1 }));

      attendance = await waitingFor(id, "approve");
      expect(attendance).toMatchObject({
        signature_state: "company_only",
        notices: 1,
        noticed_at: expect.any(String),
      });

      await goAhead(id, "approve");
      await goAhead(id, "notify_approved");
      attendance = await ended(id);

      expect(attendance).toMatchObject({
        status: "done",
        contract_status: "approved",
        options: [],
        hold: null,
        finished_at: expect.any(String),
      });
      expect(writes()).toEqual([
        "take",
        `chat: ${OPENING}`,
        "integrate",
        "start-signing",
        "chat: Conferência concluída, sem pendências. O contrato foi enviado para assinatura. Assim que o corretor e o comprador assinarem, eu aprovo.",
        "approve",
        "chat: O corretor e o comprador assinaram. Contrato aprovado.",
      ]);
    });

    test("Stops for a person when something is left to fix, and gives the contract back to the queue", async () => {
      await read([awaiting(2)]);
      source.setProposals([sourceProposal(2)]);
      source.setPeople([sourcePerson(2, { mother: "" })]);

      const { id } = await handOver(2);
      // Already in the ERP: no integration
      let attendance = await waitingFor(id, "announce");
      expect(attendance).toMatchObject({ integrated: true, integrates: false });

      const skipped = await decide(id, {
        decision: "skip",
        step_id: lastStep(attendance).id,
      });
      expect(skipped.steps[1]).toMatchObject({
        kind: "announce",
        status: "skipped",
      });

      attendance = await held(id, "review");
      expect(attendance).toMatchObject({
        verdict: "pendency",
        options: ["review", "release", "stop"],
      });
      expect(attendance.reasons).toEqual(
        expect.arrayContaining([expect.objectContaining({ kind: "finding" })]),
      );

      // The broker fills it in, and the bot checks again
      source.setPeople([sourcePerson(2)]);
      await decide(id, { decision: "review" });
      await waitingFor(id, "collect");

      await decide(id, { decision: "release" });
      attendance = await ended(id);

      expect(attendance).toMatchObject({
        status: "released",
        contract_status: "awaiting",
      });
      expect(
        attendance.steps.map(({ kind, status }) => [kind, status]),
      ).toEqual([
        ["take", "done"],
        ["announce", "skipped"],
        ["review", "done"],
        ["review", "done"],
        ["collect", "skipped"],
        ["release", "done"],
      ]);
      expect(writes()).toEqual(["take", "release"]);
    });

    test("Stopped by a person, leaves the contract as it is", async () => {
      await read([awaiting(3)]);

      const { id } = await handOver(3);
      await waitingFor(id, "announce");
      const stopped = await decide(id, { decision: "stop" });

      expect(stopped).toMatchObject({
        status: "stopped",
        options: [],
        finished_at: expect.any(String),
      });
      expect(stopped.steps.map(({ kind, status }) => [kind, status])).toEqual([
        ["take", "done"],
        ["announce", "skipped"],
      ]);
      expect(writes()).toEqual(["take"]);

      // Another contract may go to the bot now
      await read([awaiting(3), awaiting(4)]);
      const next = await handOver(4);
      await waitingFor(next.id, "announce");
      await decide(next.id, { decision: "stop" });
    });

    test("Does not take a contract someone took meanwhile", async () => {
      await read([awaiting(5)]);
      source.setContracts([
        sourceContract(5, { review: { status: STATUS.inReview } }),
      ]);

      const { id } = await handOver(5);
      const attendance = await ended(id);

      expect(attendance).toMatchObject({
        status: "refused",
        error: {
          name: "RefusedError",
          message:
            "O contrato não está mais Aguardando conferência: está Em conferência. Nada foi mudado.",
        },
      });
      expect(writes()).toEqual([]);
    });

    test("Leaves the integration to the review when the contract's product only goes after it", async () => {
      await read([awaiting(6)]);
      source.setProposals([sourceProposal(6)]);
      source.setIntegrations(6, []);
      source.state.integratesAfterReview.add(6);

      const { id } = await handOver(6);
      const attendance = await waitingFor(id, "announce");

      expect(attendance.steps[0].result).toMatchObject({
        integrated: false,
        integrates: false,
        why_not: "after_review",
      });

      await decide(id, { decision: "stop" });
    });

    test("A message refused by the source system fails, and the same step is offered again", async () => {
      await read([awaiting(7)]);
      source.state.chatAnswer = { message: "Chat indisponível." };

      const { id } = await handOver(7);
      await goAhead(id, "announce");
      const attendance = await waitingFor(id, "announce");

      expect(
        attendance.steps.map(({ kind, status }) => [kind, status]),
      ).toEqual([
        ["take", "done"],
        ["announce", "failed"],
        ["announce", "waiting"],
      ]);
      expect(attendance.steps[1].error).toMatchObject({
        message: expect.stringContaining("Chat indisponível."),
      });

      await decide(id, { decision: "stop" });
    });
  });

  describe("With seconds to sign, where the sales stand integrates", () => {
    beforeAll(async () => {
      worker = await orchestrator.startWorker({
        env: {
          ...BELL,
          BOT_SIGNATURE_WAIT_MINUTES: "0.05",
          BOT_NO_INTEGRATION_CITIES: "10",
        },
      });
    });

    afterAll(async () => {
      await orchestrator.stopWorker(worker);
    });

    test("Waits for a request sent before it, stops when the time is up and still sees the signatures afterwards", async () => {
      await read([awaiting(8)]);
      source.setProposals([sourceProposal(8, [[108, REQUEST.open]])]);
      source.setSignatures(
        108,
        signersOf({ broker: SIGNATURE.signed, buyer: SIGNATURE.waiting }),
      );
      source.setIntegrations(8, []);
      source.setPeople([sourcePerson(8)]);

      const { id } = await handOver(8);
      let attendance = await waitingFor(id, "announce");
      // Not in the ERP, but in this city the sales stand sends it
      expect(attendance.steps[0].result).toMatchObject({
        integrated: false,
        integrates: false,
        why_not: "city",
      });

      await decide(id, {
        decision: "skip",
        step_id: lastStep(attendance).id,
      });
      attendance = await held(id, "signature_late");

      expect(
        attendance.steps.map(({ kind, status }) => [kind, status]),
      ).toEqual([
        ["take", "done"],
        ["announce", "skipped"],
        ["review", "done"],
        ["wait_signatures", "late"],
      ]);
      expect(attendance).toMatchObject({
        verdict: "signature",
        signature_state: "missing_buyer",
        options: ["look", "release", "stop"],
      });

      // Looking again finds them still missing
      await decide(id, { decision: "look" });
      attendance = await until(
        id,
        (current) =>
          current.steps.filter(({ status }) => status === "late").length === 2,
        "the second look",
      );
      expect(attendance.hold).toBe("signature_late");

      // The buyer signs late, and the notice brings the bot back
      source.setSignatures(108, signedBoth());
      source.addNotification(notice(20, { contract: 8 }));
      attendance = await waitingFor(id, "approve");

      expect(attendance.steps.at(-2)).toMatchObject({
        kind: "wait_signatures",
        status: "done",
        result: expect.objectContaining({ late: true }),
      });
      expect(writes()).toEqual(["take"]);

      await decide(id, { decision: "stop" });
    });
  });

  describe("With the source system's writes off", () => {
    beforeAll(async () => {
      worker = await orchestrator.startWorker();
    });

    afterAll(async () => {
      await orchestrator.stopWorker(worker);
    });

    test("Takes nothing, and says why", async () => {
      await read([awaiting(9)]);
      const signInsBefore = source.state.signIns;

      const { id } = await handOver(9);
      const attendance = await ended(id);

      expect(attendance).toMatchObject({
        status: "refused",
        error: {
          message:
            "A escrita no sistema de origem está desligada neste worker. Nada foi mudado.",
        },
      });
      expect(writes()).toEqual([]);
      expect(source.state.signIns).toBe(signInsBefore);
    });
  });

  describe("A step the worker was doing when it stopped", () => {
    test("Ends as a failure, and the same step is offered again", async () => {
      const readingId = await seed.insertDoneReading();
      await seed.insertContracts(readingId, [
        [
          10,
          "Residencial Alfa",
          "QD 01 LT 10",
          "Corretor Teste",
          "Robô de Testes",
          "in_review",
        ],
      ]);
      const { rows } = await database.query(`
        WITH attendance AS (
          INSERT INTO bot_attendances (contract_id, integrated, integrates)
          SELECT id, true, false FROM contracts WHERE source_code = 10
          RETURNING id
        )
        INSERT INTO bot_attendance_steps (attendance_id, kind, status, finished_at)
        SELECT id, 'take', 'done', now() FROM attendance
        RETURNING attendance_id;
      `);
      // The step on its way when the worker stopped
      await database.query({
        text: "INSERT INTO bot_attendance_steps (attendance_id, kind, status, text, written_at, started_at) VALUES ($1, 'announce', 'running', 'Olá!', now(), now());",
        values: [rows[0].attendance_id],
      });

      worker = await orchestrator.startWorker({ env: BELL });
      const attendance = await waitingFor(rows[0].attendance_id, "announce");
      await orchestrator.stopWorker(worker);

      expect(
        attendance.steps.map(({ kind, status }) => [kind, status]),
      ).toEqual([
        ["take", "done"],
        ["announce", "failed"],
        ["announce", "waiting"],
      ]);
      expect(attendance.steps[1].error).toMatchObject({
        name: "InterruptedError",
      });
      expect(writes()).toEqual([]);
    });

    test("A step that ended before the next one was set goes on when the worker starts", async () => {
      const readingId = await seed.insertDoneReading();
      await seed.insertContracts(readingId, [
        [
          11,
          "Residencial Alfa",
          "QD 01 LT 11",
          "Corretor Teste",
          "Robô de Testes",
          "in_review",
          "not_sent",
        ],
      ]);
      source.setContracts([
        sourceContract(11, { review: { status: STATUS.inReview } }),
      ]);
      source.setProposals([sourceProposal(11)]);
      source.setPeople([sourcePerson(11)]);
      const id = await seed.insertBotAttendance(11, {
        steps: [
          { kind: "take", status: "done" },
          { kind: "announce", status: "done", text: "Olá!" },
        ],
      });

      worker = await orchestrator.startWorker({ env: BELL });
      const attendance = await waitingFor(id, "collect");
      await orchestrator.stopWorker(worker);

      expect(
        attendance.steps.map(({ kind, status }) => [kind, status]),
      ).toEqual([
        ["take", "done"],
        ["announce", "done"],
        ["review", "done"],
        ["collect", "waiting"],
      ]);
      expect(attendance.verdict).toBe("signature");
      expect(writes()).toEqual([]);
    });
  });
});
