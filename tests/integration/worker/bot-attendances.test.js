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
  INTEGRATION,
  notice,
  integration,
  installment,
  sourceContract,
  sourceProposal,
  sourcePerson,
  signersOf,
  chatText,
} = fakeSource;

// The bell rings every second here, instead of every five minutes, and a broker who wrote is done writing
const BELL = {
  SOURCE_WRITES: "on",
  BOT_BELL_SECONDS: "1",
  BOT_REPLY_QUIET_MINUTES: "0",
};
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
    "TRUNCATE source_usage, readings, contracts, contract_integrations, contract_status_changes, sheet_syncs, signature_sweeps, contract_signatures, contract_pendencies, contract_refreshes, contract_actions, audit_runs, contract_audits, contract_reviews, bot_reviews, review_feedback, document_kinds, bot_attendances, bot_attendance_steps, bot_bell;",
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

async function overview() {
  const response = await fetch(
    `${orchestrator.origin}/api/v1/bot-attendances`,
    await orchestrator.asWritingAdministrator(),
  );
  expect(response.status).toBe(200);
  return response.json();
}

const kindsOf = (attendance) =>
  attendance.steps.map(({ kind, status }) => [kind, status]);

async function held(id, hold) {
  return until(
    id,
    (attendance) => attendance.hold === hold,
    `the bot to stop for "${hold}"`,
  );
}

// As if the registration had been checked so many days earlier
async function daysPass(id, days) {
  await database.query({
    text: `
      UPDATE bot_attendance_steps SET finished_at = finished_at - $2 * interval '1 day'
      WHERE attendance_id = $1 AND kind = 'review';
    `,
    values: [id, days],
  });
  await database.query({
    text: `
      UPDATE contract_audits SET audited_at = audited_at - $2 * interval '1 day'
      WHERE contract_id = (SELECT contract_id FROM bot_attendances WHERE id = $1);
    `,
    values: [id, days],
  });
}

function writes() {
  return source.state.writes.map((write) =>
    write.kind === "chat" ? `chat: ${write.body}` : write.kind,
  );
}

// "Bom dia", "Boa tarde" or "Boa noite", now in Brasília
function greeting() {
  const hour = Number(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "America/Sao_Paulo",
      hour: "2-digit",
      hourCycle: "h23",
    }).format(new Date()),
  );

  return hour < 12 ? "Bom dia" : hour < 18 ? "Boa tarde" : "Boa noite";
}

function signedBoth() {
  return signersOf({ broker: SIGNATURE.signed, buyer: SIGNATURE.signed });
}

// The broker writes in the contract's chat: each message a second after the one before, as the source
// system tells them apart by the time
let wroteAt = 0;

function brokerWrites(code, body) {
  wroteAt = Math.max(Date.now(), wroteAt + 1_000);
  const at = new Date(wroteAt)
    .toLocaleString("sv-SE", { timeZone: "America/Sao_Paulo" })
    .replace(" ", "T");
  const messages = source.state.chats.get(code) ?? [];

  source.setChat(code, [
    ...messages,
    chatText(950_000 + messages.length, at, { body }),
  ]);
}

// Someone changes the contract's status on the source system's own screen
function moveTo(code, status) {
  const listed = source.state.contracts.find(({ id }) => id === code);
  listed.review = { ...listed.review, status };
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
      // As a reviewer writes to a broker: a greeting, the first name and which contract it is, for the
      // broker with more than one sale. No small talk.
      expect(lastStep(attendance).text).toMatch(
        new RegExp(`^${greeting()}, Corretor! .*contrato da QD 01 LT 01`),
      );
      expect(lastStep(attendance).text).not.toMatch(/tudo bem/i);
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

      // What comes after the first message goes straight to the point: no greeting and no lot again
      attendance = await waitingFor(id, "notify_sent");
      expect(lastStep(attendance).text).not.toMatch(
        /bom dia|boa tarde|boa noite/i,
      );
      expect(lastStep(attendance).text).not.toMatch(/\bQD\b|\bLT\b/);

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
      // The ERP has nothing to bill: the person ends it
      attendance = await held(id, "bill_missing");
      expect(attendance.options).toEqual(["bill", "stop"]);
      await decide(id, { decision: "stop" });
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
        expect.stringMatching(/^chat: .*assinatura/),
        "approve",
        expect.stringMatching(/^chat: .*[Cc]ontrato aprovado/),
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

      // The person would rather not write to the broker: the bot stops
      attendance = await waitingFor(id, "ask_fix");
      expect(lastStep(attendance).text).toBe(
        "Conferi o contrato e falta preencher nome da mãe. Consegue ajustar? Me avisa aqui que eu confiro de novo.",
      );
      await decide(id, {
        decision: "skip",
        step_id: lastStep(attendance).id,
      });
      attendance = await held(id, "review");
      expect(attendance).toMatchObject({
        verdict: "pendency",
        options: ["review", "ask", "release", "stop"],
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
        ["ask_fix", "skipped"],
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
        integrates_after: true,
      });

      await decide(id, { decision: "stop" });
    });

    test("Asks the broker for what is missing and checks again when they answer, without asking twice", async () => {
      await read([awaiting(12)]);
      source.setProposals([sourceProposal(12)]);
      source.setPeople([sourcePerson(12, { mother: "" })]);
      source.addNotification(notice(30, { contract: 12 }));

      const { id } = await handOver(12);
      await goAhead(id, "announce");
      await goAhead(id, "ask_fix");
      let attendance = await until(
        id,
        (current) => lastStep(current).kind === "wait_broker",
        "the wait for the broker",
      );
      expect(attendance).toMatchObject({
        hold: null,
        options: ["review", "ask", "release", "stop"],
        // The notice from before the bot took the contract is not news
        notices: 0,
      });

      // "I'll send it later": checked again, the same is missing, and the bot does not repeat itself
      source.addNotification(notice(31, { contract: 12 }));
      attendance = await until(
        id,
        (current) =>
          current.steps.filter(({ kind }) => kind === "wait_broker").length ===
          2,
        "the second wait",
      );
      expect(kindsOf(attendance)).toEqual([
        ["take", "done"],
        ["announce", "done"],
        ["review", "done"],
        ["ask_fix", "done"],
        ["wait_broker", "done"],
        ["review", "done"],
        ["wait_broker", "running"],
      ]);

      // Now it is filled in
      source.setPeople([sourcePerson(12)]);
      source.addNotification(notice(32, { contract: 12 }));
      attendance = await waitingFor(id, "collect");
      expect(attendance).toMatchObject({ verdict: "signature", notices: 2 });
      expect(writes()).toEqual([
        "take",
        expect.stringMatching(/^chat: /),
        "chat: Conferi o contrato e falta preencher nome da mãe. Consegue ajustar? Me avisa aqui que eu confiro de novo.",
      ]);

      await decide(id, { decision: "stop" });
    });

    test("Told that a person already asked the broker, writes nothing of its own and waits for the answer all the same", async () => {
      await read([awaiting(10)]);
      source.setProposals([sourceProposal(10)]);
      source.setPeople([sourcePerson(10, { mother: "" })]);
      source.addNotification(notice(50, { contract: 10 }));

      const { id } = await handOver(10);
      await goAhead(id, "announce");
      let attendance = await waitingFor(id, "ask_fix");
      expect(attendance.options).toEqual([
        "go",
        "skip",
        "asked",
        "release",
        "stop",
      ]);

      await decide(id, {
        decision: "asked",
        step_id: lastStep(attendance).id,
      });
      attendance = await until(
        id,
        (current) => lastStep(current).kind === "wait_broker",
        "the wait for the broker",
      );
      expect(attendance).toMatchObject({
        hold: null,
        options: ["review", "ask", "release", "stop"],
      });
      // The words the bot had ready did not go, and are not kept as if they had
      expect(attendance.steps.at(-2)).toMatchObject({
        kind: "ask_fix",
        status: "skipped",
        text: null,
        result: { asked: true },
      });

      // The broker answers and the same is missing: the bot goes on waiting, and still asks nothing
      source.addNotification(notice(51, { contract: 10 }));
      attendance = await until(
        id,
        (current) =>
          current.steps.filter(({ kind }) => kind === "wait_broker").length ===
          2,
        "the second wait",
      );
      expect(kindsOf(attendance)).toEqual([
        ["take", "done"],
        ["announce", "done"],
        ["review", "done"],
        ["ask_fix", "skipped"],
        ["wait_broker", "done"],
        ["review", "done"],
        ["wait_broker", "running"],
      ]);

      // Now it is filled in
      source.setPeople([sourcePerson(10)]);
      source.addNotification(notice(52, { contract: 10 }));
      attendance = await waitingFor(id, "collect");
      expect(attendance).toMatchObject({ verdict: "signature" });
      expect(writes()).toEqual(["take", expect.stringMatching(/^chat: /)]);

      await decide(id, { decision: "stop" });
    });

    test("With something a person saw and its check did not, sends the broker their words in the place of the approval, waits and checks again", async () => {
      await read([awaiting(44)]);
      source.setProposals([sourceProposal(44, [[144, REQUEST.open]])]);
      source.setSignatures(144, signedBoth());
      source.setPeople([sourcePerson(44)]);

      const { id } = await handOver(44);
      await goAhead(id, "announce");
      let attendance = await waitingFor(id, "approve");
      expect(attendance).toMatchObject({
        verdict: "approve",
        options: ["go", "ask", "release", "stop"],
      });

      await decide(id, {
        decision: "ask",
        text: "Falta corrigir a data do casamento.",
      });
      attendance = await until(
        id,
        (current) => lastStep(current).kind === "wait_broker",
        "the wait for the broker",
      );
      expect(kindsOf(attendance)).toEqual([
        ["take", "done"],
        ["announce", "done"],
        ["review", "done"],
        ["approve", "skipped"],
        ["ask_broker", "done"],
        ["wait_broker", "running"],
      ]);
      // Its own opinion did not change, and another request of the person's may follow
      expect(attendance).toMatchObject({
        verdict: "approve",
        hold: null,
        options: ["review", "ask", "release", "stop"],
      });
      expect(writes()).toEqual([
        "take",
        expect.stringMatching(/^chat: /),
        "chat: Falta corrigir a data do casamento.",
      ]);

      // The broker answers: checked again, and only then is the approval offered once more
      brokerWrites(44, "Corrigido.");
      source.addNotification(notice(60, { contract: 44 }));
      attendance = await waitingFor(id, "approve");
      expect(kindsOf(attendance).slice(-3)).toEqual([
        ["wait_broker", "done"],
        ["review", "done"],
        ["approve", "waiting"],
      ]);
      expect(writes()).not.toContain("approve");

      await decide(id, { decision: "stop" });
    });

    test("A request of the person's that crossed a message of the broker is not sent, and is offered again as they wrote it", async () => {
      await read([awaiting(45)]);
      source.setProposals([sourceProposal(45, [[145, REQUEST.open]])]);
      source.setSignatures(145, signedBoth());
      source.setPeople([sourcePerson(45)]);

      const { id } = await handOver(45);
      await goAhead(id, "announce");
      await waitingFor(id, "approve");

      // The broker writes in the very second of the bot's opening message, the last one it read
      const chat = source.state.chats.get(45);
      source.setChat(45, [
        ...chat,
        chatText(950_045, chat.at(-1).at, {
          body: "O cliente mudou de endereço.",
        }),
      ]);
      await decide(id, {
        decision: "ask",
        text: "Falta o comprovante de endereço novo.",
      });
      let attendance = await waitingFor(id, "ask_broker");
      expect(kindsOf(attendance).slice(-3)).toEqual([
        ["approve", "skipped"],
        ["ask_broker", "refused"],
        ["ask_broker", "waiting"],
      ]);
      expect(attendance.steps.at(-2)).toMatchObject({
        result: { unheard: true },
      });
      expect(lastStep(attendance).text).toBe(
        "Falta o comprovante de endereço novo.",
      );
      // The request that waits is the one whose words can be changed: no second one beside it
      expect(attendance.options).toEqual(["go", "skip", "release", "stop"]);
      expect(writes()).not.toContain(
        "chat: Falta o comprovante de endereço novo.",
      );

      // Read by the person, the same words go, and the bot waits for the answer
      await goAhead(id, "ask_broker");
      await until(
        id,
        (current) => lastStep(current).kind === "wait_broker",
        "the wait for the broker",
      );
      expect(writes().at(-1)).toBe(
        "chat: Falta o comprovante de endereço novo.",
      );

      await decide(id, { decision: "stop" });
    });

    test("Leaves a write alone when the broker wrote in the chat since the last reading, and offers it again", async () => {
      await read([awaiting(41)]);
      source.setProposals([sourceProposal(41)]);
      source.setIntegrations(41, []);
      source.setPeople([sourcePerson(41)]);

      const { id } = await handOver(41);
      await goAhead(id, "announce");
      let attendance = await waitingFor(id, "integrate");
      expect(attendance.last_message).toBeNull();

      // The broker answers the opening message, and the person gives the go-ahead without having seen it
      brokerWrites(41, "Essa venda é de um treinamento.");
      await decide(id, { decision: "go", step_id: lastStep(attendance).id });
      attendance = await until(
        id,
        (current) =>
          current.steps.filter(({ kind }) => kind === "integrate").length === 2,
        "the integration to be offered again",
      );
      expect(kindsOf(attendance)).toEqual([
        ["take", "done"],
        ["announce", "done"],
        ["integrate", "refused"],
        ["integrate", "waiting"],
      ]);
      expect(attendance.steps[2]).toMatchObject({
        result: { unheard: true },
        error: {
          message:
            "O corretor escreveu no chat depois da última leitura. Nada foi mudado.",
        },
      });
      expect(attendance.last_message).toMatchObject({ from: "broker" });
      expect(writes()).toEqual(["take", expect.stringMatching(/^chat: /)]);

      // Now the message is in the person's sight: the same go-ahead goes through
      await goAhead(id, "integrate");
      attendance = await waitingFor(id, "collect");
      expect(writes()).toEqual([
        "take",
        expect.stringMatching(/^chat: /),
        "integrate",
      ]);

      // The same before the contract goes to be signed, in the reading that step makes of the contract
      brokerWrites(41, "O cliente pediu para esperar.");
      await decide(id, { decision: "go", step_id: lastStep(attendance).id });
      attendance = await until(
        id,
        (current) =>
          current.steps.filter(({ kind }) => kind === "collect").length === 2,
        "the signature to be offered again",
      );
      expect(attendance.steps.at(-2)).toMatchObject({
        kind: "collect",
        status: "refused",
        result: { unheard: true },
      });
      expect(lastStep(attendance)).toMatchObject({
        kind: "collect",
        status: "waiting",
      });
      expect(writes()).not.toContain("start-signing");

      await decide(id, { decision: "stop" });
    });

    test("Goes on waiting for the broker of a contract sent back to them with pendencies, and checks it again when they return it", async () => {
      await read([awaiting(42)]);
      source.setProposals([sourceProposal(42)]);
      source.setPeople([sourcePerson(42, { mother: "" })]);
      source.addNotification(notice(60, { contract: 42 }));

      const { id } = await handOver(42);
      await goAhead(id, "announce");
      await goAhead(id, "ask_fix");
      await until(
        id,
        (current) => lastStep(current).kind === "wait_broker",
        "the wait for the broker",
      );

      // A person sends the contract back to the broker on the source system's own screen. The broker
      // writes, and the same is missing: the bot goes on waiting
      moveTo(42, STATUS.pending);
      source.addNotification(notice(61, { contract: 42 }));
      let attendance = await until(
        id,
        (current) =>
          current.steps.filter(({ kind }) => kind === "wait_broker").length ===
          2,
        "the second wait",
      );
      expect(attendance).toMatchObject({
        contract_status: "pending",
        hold: null,
        options: ["review", "ask", "release", "stop"],
      });

      // The broker fills it in and returns the contract
      source.setPeople([sourcePerson(42)]);
      moveTo(42, STATUS.corrected);
      source.addNotification(notice(62, { contract: 42 }));
      attendance = await waitingFor(id, "collect");
      expect(attendance).toMatchObject({
        contract_status: "corrected",
        verdict: "signature",
        hold: null,
      });
      expect(writes()).toEqual([
        "take",
        expect.stringMatching(/^chat: /),
        expect.stringMatching(/^chat: Conferi o contrato e falta/),
      ]);

      await decide(id, { decision: "stop" });
    });

    test("Stops for a person when the contract leaves its review without the broker having been asked", async () => {
      await read([awaiting(43)]);
      source.setProposals([sourceProposal(43)]);
      source.setPeople([sourcePerson(43)]);

      const { id } = await handOver(43);
      const attendance = await waitingFor(id, "announce");
      moveTo(43, STATUS.pending);
      await decide(id, { decision: "go", step_id: lastStep(attendance).id });

      const stopped = await held(id, "moved");
      expect(stopped).toMatchObject({
        contract_status: "pending",
        options: ["release", "stop"],
      });

      await decide(id, { decision: "stop" });
    });

    test("Takes another contract while the first waits for the signatures, and goes on with each at its notice", async () => {
      await read([awaiting(13), awaiting(14)]);
      source.setProposals([
        sourceProposal(13, [[113, REQUEST.open]]),
        sourceProposal(14, [[114, REQUEST.open]]),
      ]);
      const waitingBuyer = signersOf({
        broker: SIGNATURE.signed,
        buyer: SIGNATURE.waiting,
      });
      source.setSignatures(113, waitingBuyer);
      source.setSignatures(114, waitingBuyer);
      source.setPeople([sourcePerson(13), sourcePerson(14)]);
      source.addNotification(notice(40, { kind: NOTICE.credit }));

      const waitsToSign = (current) =>
        lastStep(current).kind === "wait_signatures";
      const first = await handOver(13);
      await goAhead(first.id, "announce");
      await until(first.id, waitsToSign, "the first to wait");

      const second = await handOver(14);
      await goAhead(second.id, "announce");
      await until(second.id, waitsToSign, "the second to wait");
      expect(await overview()).toMatchObject({
        open: [{}, {}],
        busy: false,
        waiting_count: 0,
      });

      // The second signs first
      source.setSignatures(114, signedBoth());
      source.addNotification(notice(41, { contract: 14 }));
      await waitingFor(second.id, "approve");
      expect(waitsToSign(await find(first.id))).toBe(true);
      expect((await overview()).open.map((item) => item.id)).toEqual([
        second.id,
        first.id,
      ]);

      source.setSignatures(113, signedBoth());
      source.addNotification(notice(42, { contract: 13 }));
      await waitingFor(first.id, "approve");

      await decide(first.id, { decision: "stop" });
      await decide(second.id, { decision: "stop" });
    });

    test("Checks the registration again when the signatures took more than two days, before the approval", async () => {
      await read([awaiting(27)]);
      source.setProposals([sourceProposal(27, [[127, REQUEST.open]])]);
      source.setSignatures(
        127,
        signersOf({ broker: SIGNATURE.signed, buyer: SIGNATURE.waiting }),
      );
      source.setPeople([sourcePerson(27)]);

      const { id } = await handOver(27);
      await goAhead(id, "announce");
      await until(
        id,
        (current) => lastStep(current).kind === "wait_signatures",
        "the wait for the signatures",
      );
      await daysPass(id, 3);
      source.setSignatures(127, signedBoth());
      source.addNotification(notice(50, { contract: 27 }));

      const checkedAgain = await waitingFor(id, "approve");
      expect(kindsOf(checkedAgain).slice(-3)).toEqual([
        ["wait_signatures", "done"],
        ["review", "done"],
        ["approve", "waiting"],
      ]);

      // The go-ahead comes days later: nothing is approved from what the registration was
      await daysPass(id, 3);
      await goAhead(id, "approve");
      const stopped = await held(id, "review");

      expect(lastStep(stopped)).toMatchObject({
        kind: "approve",
        status: "refused",
        error: {
          message:
            "O cadastro foi conferido há mais de 2 dias. Confira de novo antes de aprovar. Nada foi aprovado.",
        },
      });
      expect(stopped.verdict).toBe("recheck");
      expect(stopped.options).toContain("review");
      expect(writes()).not.toContain("approve");

      await decide(id, { decision: "review" });
      await waitingFor(id, "approve");
      await decide(id, { decision: "stop" });
    });

    test("Once approved, sends it to the ERP and the broker the bill of the commission, each with a go-ahead", async () => {
      await read([awaiting(15)]);
      source.setProposals([sourceProposal(15, [[115, REQUEST.open]])]);
      source.setSignatures(115, signedBoth());
      source.setPeople([sourcePerson(15)]);
      source.setIntegrations(15, []);
      source.state.integratesAfterReview.add(15);
      source.setInstallments(15, [
        installment(2, { due: "2027-02-10" }),
        installment(1),
        installment(1, { kind: "PF", value: 900, due: "2026-12-30" }),
      ]);

      const { id } = await handOver(15);
      await goAhead(id, "announce");
      await goAhead(id, "approve");
      await goAhead(id, "integrate");
      let attendance = await waitingFor(id, "notify_approved");
      expect(lastStep(attendance).text).toContain("boleto");
      await goAhead(id, "notify_approved");

      // The first installment of the commission, not the client's own: the person sees it before the bill
      attendance = await waitingFor(id, "bill");
      expect(attendance.steps.at(-2)).toMatchObject({
        kind: "find_bill",
        status: "done",
        result: {
          integrated: true,
          installment: {
            number: "1",
            type: "CM",
            amount: 1350.5,
            due: "2027-01-10",
            issued: false,
          },
        },
      });
      expect(attendance.options).toEqual(["go", "skip", "stop"]);

      await goAhead(id, "bill");
      attendance = await waitingFor(id, "send_bill");
      expect(lastStep(attendance).text).toMatch(/boleto.*10\/01/i);
      await goAhead(id, "send_bill", { text: "Segue o boleto, vence dia 10." });
      attendance = await ended(id);

      expect(attendance).toMatchObject({ status: "done", integrated: true });
      expect(source.state.writes.slice(-2)).toEqual([
        {
          kind: "proposal-bill",
          sale: 15,
          item: { number: 1, type: "CM", general: "1/3", value: "1.350,50" },
        },
        {
          kind: "chat",
          sale: 15,
          body: "Segue o boleto, vence dia 10.",
          file: {
            name: "boleto.pdf",
            type: "application/pdf",
            content: "%PDF-1.7 boleto",
          },
        },
      ]);
      // The bill itself is not kept
      const kept = await database.query(
        "SELECT row_to_json(bot_attendance_steps)::text AS step FROM bot_attendance_steps;",
      );
      expect(kept.rows.map(({ step }) => step).join()).not.toContain("PDF");
    });

    test("A bill the ERP refuses is looked at again before another try, and one that exists is not issued twice", async () => {
      await read([awaiting(16)]);
      source.setProposals([sourceProposal(16, [[116, REQUEST.open]])]);
      source.setSignatures(116, signedBoth());
      source.setPeople([sourcePerson(16)]);
      source.setIntegrations(16, [integration(16, INTEGRATION.sold)]);
      source.setInstallments(16, [installment(1)]);
      source.state.billAnswer = { message: "ERP fora do ar." };

      const { id } = await handOver(16);
      await goAhead(id, "announce");
      await goAhead(id, "approve");
      await goAhead(id, "notify_approved");
      await goAhead(id, "bill");
      let attendance = await until(
        id,
        (current) => kindsOf(current).at(-1).join() === "bill,waiting",
        "the bill to be offered again",
      );
      expect(kindsOf(attendance).slice(-4)).toEqual([
        ["find_bill", "done"],
        ["bill", "failed"],
        ["find_bill", "done"],
        ["bill", "waiting"],
      ]);
      expect(attendance.steps.at(-3).error.message).toBe(
        "O sistema de origem não gerou o boleto: ERP fora do ar.",
      );

      // Someone issued it meanwhile
      source.setInstallments(16, [installment(1, { billCode: 700_016 })]);
      await goAhead(id, "bill");
      attendance = await waitingFor(id, "send_bill");
      expect(attendance.steps.at(-2).result).toEqual({ already: true });
      await goAhead(id, "send_bill");
      expect((await ended(id)).status).toBe("done");

      expect(writes().filter((kind) => kind === "sale-bill")).toHaveLength(1);
      expect(source.state.writes.at(-1).file.content).toBe("%PDF-1.7 boleto");
    });

    test("At each of its times, picks the contract waiting the longest and only takes it with the go-ahead", async () => {
      await read([awaiting(17), awaiting(18), awaiting(19)]);
      await database.query(`
        UPDATE contracts SET sent_at = now() - (20 - source_code) * interval '1 day';
      `);
      // Someone took the oldest one since the reading
      source.setContracts([
        sourceContract(17, { review: { status: STATUS.inReview } }),
        awaiting(18),
        awaiting(19),
      ]);

      await orchestrator.sendBotPickJob();
      const { open } = await retry(
        async () => {
          const current = await overview();
          expect(current.open).toHaveLength(1);
          return current;
        },
        { retries: 100, minTimeout: 200, factor: 1 },
      );
      expect(open[0]).toMatchObject({
        source_code: 18,
        scheduled: true,
        contract_status: "awaiting",
        options: ["go", "skip"],
        steps: [{ kind: "take", status: "waiting" }],
      });
      expect(writes()).toEqual([]);

      // Left to the reviewers, it is not picked again: the next one is
      await decide(open[0].id, {
        decision: "skip",
        step_id: open[0].steps[0].id,
      });
      expect((await find(open[0].id)).status).toBe("passed");
      await orchestrator.sendBotPickJob();
      const next = await retry(
        async () => {
          const current = await overview();
          expect(current.open).toHaveLength(1);
          return current.open[0];
        },
        { retries: 100, minTimeout: 200, factor: 1 },
      );
      expect(next.source_code).toBe(19);
      await goAhead(next.id, "take");
      await waitingFor(next.id, "announce");
      expect(writes()).toEqual(["take"]);

      await decide(next.id, { decision: "stop" });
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

  describe("With a limit of contracts in a day", () => {
    beforeAll(async () => {
      worker = await orchestrator.startWorker({
        env: { ...BELL, BOT_DAILY_LIMIT: "1" },
      });
    });

    afterAll(async () => {
      await orchestrator.stopWorker(worker);
    });

    test("Takes no more than it, by itself or handed by a person", async () => {
      await read([awaiting(20), awaiting(21)]);

      const { id } = await handOver(20);
      await waitingFor(id, "announce");
      await decide(id, { decision: "stop" });
      expect((await overview()).today).toEqual({ used: 1, limit: 1 });

      const response = await fetch(
        `${orchestrator.origin}/api/v1/bot-attendances`,
        await orchestrator.asWritingAdministrator({
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ source_code: 21 }),
        }),
      );
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        message: "O bot já assumiu 1 contratos hoje, o limite do dia.",
      });

      await orchestrator.sendBotPickJob();
      await retry(
        () =>
          expect(worker.readOutput()).toContain(
            "bot's pick skipped: it already took the day's limit of contracts",
          ),
        { retries: 100, minTimeout: 200, factor: 1 },
      );
      expect((await overview()).open).toEqual([]);
      expect(writes()).toEqual(["take"]);
    });
  });

  describe("Where the ERP issues the bill of the commission by itself", () => {
    beforeAll(async () => {
      worker = await orchestrator.startWorker({
        env: { ...BELL, BOT_NO_BILL_CITIES: "10" },
      });
    });

    afterAll(async () => {
      await orchestrator.stopWorker(worker);
    });

    test("Approves, asks the broker whether the client got the bill and ends there", async () => {
      await read([awaiting(46)]);
      source.setProposals([sourceProposal(46, [[146, REQUEST.open]])]);
      source.setSignatures(146, signedBoth());
      source.setPeople([sourcePerson(46)]);
      source.setInstallments(46, [installment(1)]);

      const { id } = await handOver(46);
      await goAhead(id, "announce");
      await goAhead(id, "approve");
      let attendance = await waitingFor(id, "notify_approved");
      expect(lastStep(attendance).text).toMatch(
        /[Cc]ontrato aprovado. O cliente já recebeu o boleto\?$/,
      );

      await goAhead(id, "notify_approved");
      attendance = await ended(id);

      expect(attendance).toMatchObject({
        status: "done",
        contract_status: "approved",
      });
      expect(kindsOf(attendance).slice(-2)).toEqual([
        ["approve", "done"],
        ["notify_approved", "done"],
      ]);
      expect(source.state.writes.map(({ kind }) => kind)).toEqual([
        "take",
        "chat",
        "approve",
        "chat",
      ]);
    });

    test("Asks nothing about a bill of a contract that is not in the ERP: it has none", async () => {
      await read([awaiting(47)]);
      source.setProposals([sourceProposal(47, [[147, REQUEST.open]])]);
      source.setSignatures(147, signedBoth());
      source.setPeople([sourcePerson(47)]);
      source.setIntegrations(47, []);

      const { id } = await handOver(47);
      await goAhead(id, "announce");
      // The person leaves the integration out
      const waiting = await waitingFor(id, "integrate");
      await decide(id, { decision: "skip", step_id: lastStep(waiting).id });
      await goAhead(id, "approve");
      const attendance = await waitingFor(id, "notify_approved");

      expect(lastStep(attendance).text).toMatch(/[Cc]ontrato aprovado/);
      expect(lastStep(attendance).text).not.toContain("boleto");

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
        options: ["look", "ask", "release", "stop"],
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

  describe("Without a notice of the signatures", () => {
    beforeAll(async () => {
      worker = await orchestrator.startWorker({
        env: {
          ...BELL,
          BOT_SIGNATURE_WAIT_MINUTES: "0.02",
          BOT_SIGNATURE_LOOK_MINUTES: "0.05",
        },
      });
    });

    afterAll(async () => {
      await orchestrator.stopWorker(worker);
    });

    test("Looks at the contract by itself once in a while, also after the time was up", async () => {
      await read([awaiting(22)]);
      source.setProposals([sourceProposal(22, [[122, REQUEST.open]])]);
      source.setSignatures(
        122,
        signersOf({ broker: SIGNATURE.signed, buyer: SIGNATURE.waiting }),
      );
      source.setPeople([sourcePerson(22)]);

      const { id } = await handOver(22);
      await goAhead(id, "announce");
      await held(id, "signature_late");

      source.setSignatures(122, signedBoth());
      const attendance = await waitingFor(id, "approve");
      expect(attendance).toMatchObject({
        notices: 0,
        signature_state: "company_only",
      });

      await decide(id, { decision: "stop" });
    });
  });

  describe("Outside the hours of the day in which it watches", () => {
    beforeAll(async () => {
      worker = await orchestrator.startWorker({
        env: {
          ...BELL,
          BOT_SIGNATURE_LOOK_MINUTES: "0.01",
          BOT_WATCH_HOURS: "0-0",
        },
      });
    });

    afterAll(async () => {
      await orchestrator.stopWorker(worker);
    });

    test("Asks nothing of the source system while the contract waits", async () => {
      await read([awaiting(23)]);
      source.setProposals([sourceProposal(23, [[123, REQUEST.open]])]);
      source.setSignatures(
        123,
        signersOf({ broker: SIGNATURE.signed, buyer: SIGNATURE.waiting }),
      );
      source.setPeople([sourcePerson(23)]);

      const { id } = await handOver(23);
      await goAhead(id, "announce");
      await until(
        id,
        (attendance) =>
          lastStep(attendance).kind === "wait_signatures" &&
          lastStep(attendance).status === "running",
        "the bot to wait for the signatures",
      );

      const requests = source.state.timeline.length;
      source.setSignatures(123, signedBoth());
      source.addNotification(notice(30, { contract: 23 }));
      // Three beats
      await new Promise((resolve) => setTimeout(resolve, 3_000));

      expect(source.state.timeline).toHaveLength(requests);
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
