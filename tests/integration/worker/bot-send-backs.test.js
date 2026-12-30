import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import retry from "async-retry";
import { tmpdir } from "node:os";
import { join } from "node:path";
import database from "#infra/database.js";
import fakeSource from "#tests/fake-source.js";
import orchestrator from "#tests/orchestrator.js";

const {
  CHAT,
  FILE,
  LINKED,
  REQUEST_STATE,
  SEND_BACK,
  STATUS,
  TAB_VERDICT,
  chatText,
  notice,
  requestStatusChange,
  sourceContract,
  sourcePerson,
  sourceProposal,
} = fakeSource;

// The message that goes with the return: what is to fix is in the requests, not in it, and the broker is
// asked to tell in the chat, not to send the contract back
const MESSAGE =
  /^Conferi o contrato.*(abri aqui no chat|solicitações aqui do chat).*[Mm]e avisa aqui/;

let source;
let worker;
let folder;

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
  source = await fakeSource.start();

  // The profile of the other tests has no form of the review: here the bot sends a contract back
  const profile = JSON.parse(
    await readFile(process.env.SOURCE_PROFILE, "utf8"),
  );
  profile.writes.sendBack = SEND_BACK;
  // And it asks more of a spouse, as a real registration does: enough fields for the bot to say them
  // all at once
  profile.registration.detail.linked.spouseRequired.push(
    { id: "birth_date", label: "Nascimento", field: "born" },
    { id: "identity_number", label: "RG", field: "idNumber" },
    { id: "identity_issuer", label: "Órgão expedidor", field: "idIssuer" },
  );
  folder = await mkdtemp(join(tmpdir(), "terene-profile-"));
  const path = join(folder, "profile.json");
  await writeFile(path, JSON.stringify(profile));
  worker = await orchestrator.startWorker({
    env: {
      SOURCE_PROFILE: path,
      SOURCE_WRITES: "on",
      // The bell rings every second, and a broker who wrote is done writing
      BOT_BELL_SECONDS: "1",
      BOT_REPLY_QUIET_MINUTES: "0",
    },
  });
});

afterAll(async () => {
  await orchestrator.stopWorker(worker);
  await source.close();
  await rm(folder, { recursive: true });
});

beforeEach(async () => {
  source.reset();
  await database.query(
    "TRUNCATE source_usage, readings, contracts, contract_integrations, contract_status_changes, sheet_syncs, signature_sweeps, contract_signatures, contract_pendencies, contract_refreshes, contract_actions, audit_runs, contract_audits, contract_reviews, bot_reviews, review_feedback, document_kinds, bot_attendances, bot_attendance_steps, bot_bell;",
  );
});

// One contract awaiting review, as a reading and a signature sweep see it, with its client's
// registration and the ones of the people linked to it. Then only what the bot does is kept.
async function read(code, person, linked = []) {
  source.setContracts([
    sourceContract(code, { review: { status: STATUS.awaiting } }),
  ]);
  const { id } = await orchestrator.requestReading();
  expect((await orchestrator.waitForReading(id)).status).toBe("done");
  const sweep = await orchestrator.requestSignatureSweep();
  expect((await orchestrator.waitForSignatureSweep(sweep.id)).status).toBe(
    "done",
  );
  source.setProposals([sourceProposal(code)]);
  source.setPeople([sourcePerson(code, person), ...linked]);
  source.state.writes.length = 0;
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

const lastStep = (attendance) => attendance.steps.at(-1);
const kindsOf = (attendance) =>
  attendance.steps.map(({ kind, status }) => [kind, status]);
const countOf = (attendance, kind) =>
  attendance.steps.filter((step) => step.kind === kind).length;

// The attendance once it reaches what the test waits for
async function until(id, reached, what) {
  return retry(
    async () => {
      const attendance = await find(id);

      if (!reached(attendance)) {
        throw new Error(
          `Waiting for ${what}: ${JSON.stringify(kindsOf(attendance).map((step) => step.join(" ")))}`,
        );
      }

      return attendance;
    },
    { retries: 150, minTimeout: 200, factor: 1 },
  );
}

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

async function goAhead(id, kind) {
  const attendance = await waitingFor(id, kind);
  return decide(id, { decision: "go", step_id: lastStep(attendance).id });
}

async function waitingForBroker(id, times = 1) {
  return until(
    id,
    (attendance) =>
      lastStep(attendance).kind === "wait_broker" &&
      countOf(attendance, "wait_broker") === times,
    `wait number ${times} for the broker`,
  );
}

// Every write the source system received, in a line each
function writes() {
  return source.state.writes.map((write) => {
    switch (write.kind) {
      case "chat":
        return `chat: ${write.body}`;
      case "verdict":
        return `verdict ${write.tab}: ${write.status}`;
      case "comment":
        return `comment ${write.tab}/${write.field}: ${write.text}`;
      case "request":
        return `request #${write.timeline} ${write.field}: ${write.note}`;
      default:
        return write.kind;
    }
  });
}

// Someone changes the contract's status on the source system's own screen
function moveTo(code, status) {
  const listed = source.state.contracts.find(({ id }) => id === code);
  listed.review = { ...listed.review, status };
}

const now = () =>
  new Date()
    .toLocaleString("sv-SE", { timeZone: "America/Sao_Paulo" })
    .replace(" ", "T");

describe("The review bot sending a contract back to its broker", () => {
  test("Comments what is to fix on the form of the review, opens the request of each comment and returns the contract, after one go-ahead", async () => {
    // The mother's name in blank and no proof of address
    await read(1, {
      mother: "",
      files: [FILE.identity, FILE.birthCertificate],
    });
    source.addNotification(notice(10, { contract: 1 }));

    const { id } = await handOver(1);
    await goAhead(id, "announce");
    let attendance = await waitingFor(id, "send_back");

    expect(kindsOf(attendance)).toEqual([
      ["take", "done"],
      ["announce", "done"],
      ["review", "done"],
      ["send_back", "waiting"],
    ]);
    // Each thing in its field of the form, for the person to see before the go-ahead
    expect(attendance.steps[2].result.comments).toEqual([
      {
        tab: "person",
        field: "mother",
        label: "Person › Mother",
        text: "Preencher nome da mãe.",
      },
      {
        tab: "address",
        field: "street",
        label: "Address › Street",
        text: "Anexar comprovante de endereço.",
      },
    ]);
    expect(lastStep(attendance).text).toMatch(MESSAGE);
    expect(attendance.options).toEqual(["go", "skip", "release", "stop"]);
    expect(writes()).toEqual(["take", expect.stringMatching(/^chat: /)]);

    // The page shows the same comments beside the button
    const page = await fetch(
      `${orchestrator.origin}/bot/atendimento`,
      await orchestrator.asWritingAdministrator(),
    );
    const html = await page.text();
    expect(page.status).toBe(200);
    expect(html).toContain("Person › Mother: Preencher nome da mãe.");
    expect(html).toContain("Address › Street: Anexar comprovante de endereço.");
    expect(html).toContain("Devolver ao corretor</button>");

    await goAhead(id, "send_back");
    attendance = await waitingForBroker(id);

    expect(writes().slice(2)).toEqual([
      `verdict person: ${TAB_VERDICT.refused}`,
      "comment person/mother: Preencher nome da mãe.",
      "request #0 Person › Mother: Preencher nome da mãe.",
      `verdict address: ${TAB_VERDICT.refused}`,
      "comment address/street: Anexar comprovante de endereço.",
      "request #1 Address › Street: Anexar comprovante de endereço.",
      `verdict contacts: ${TAB_VERDICT.approved}`,
      `verdict sale: ${TAB_VERDICT.approved}`,
      expect.stringMatching(new RegExp(`^chat: ${MESSAGE.source.slice(1)}`)),
      "return",
    ]);
    expect(attendance).toMatchObject({
      contract_status: "pending",
      hold: null,
      options: ["review", "ask", "release", "stop"],
    });
    expect(attendance.steps.at(-2)).toMatchObject({
      kind: "send_back",
      status: "done",
      result: { comments: 2, status_after: "pending" },
    });

    // The broker writes that it will take a day: the contract is still with them, and the bot waits
    source.addNotification(notice(11, { contract: 1 }));
    attendance = await waitingForBroker(id, 2);
    expect(attendance).toMatchObject({
      contract_status: "pending",
      verdict: "pendency",
      hold: null,
    });

    // They fix it, close the two requests and return the contract
    const requests = source.state.chats
      .get(1)
      .filter(({ kind }) => kind === CHAT.request);
    source.setPeople([sourcePerson(1)]);
    source.setChat(1, [
      ...source.state.chats.get(1),
      ...requests.map((request, index) =>
        requestStatusChange(970_000 + index, now(), {
          requestId: request.id,
          state: REQUEST_STATE.resolved,
        }),
      ),
    ]);
    moveTo(1, STATUS.corrected);
    source.addNotification(notice(12, { contract: 1 }));

    attendance = await waitingFor(id, "collect");
    expect(attendance).toMatchObject({
      contract_status: "corrected",
      verdict: "signature",
    });
    // Nothing else was written since the return
    expect(writes().at(-1)).toBe("return");

    await decide(id, { decision: "stop" });
  });

  test("A return that stops in the middle is left for a person to finish, and is never written again", async () => {
    await read(2, { mother: "" });
    source.state.formAnswers.comment = { message: "Comment refused." };

    const { id } = await handOver(2);
    await goAhead(id, "announce");
    await goAhead(id, "send_back");

    let attendance = await until(
      id,
      (current) => current.hold === "send_back_failed",
      'the bot to stop for "send_back_failed"',
    );
    expect(lastStep(attendance)).toMatchObject({
      kind: "send_back",
      status: "failed",
      result: { written: true, status_after: "in_review" },
      error: {
        message:
          "O sistema de origem não comentou na conferência: Comment refused.",
      },
    });
    expect(attendance.options).toEqual(["review", "ask", "release", "stop"]);
    expect(writes().slice(2)).toEqual([
      `verdict person: ${TAB_VERDICT.refused}`,
      "comment person/mother: Preencher nome da mãe.",
    ]);

    // The person finishes it on the source system's own screen and asks for another check: the contract
    // is with the broker, and the bot waits for them without writing anything
    moveTo(2, STATUS.pending);
    await decide(id, { decision: "review" });
    attendance = await waitingForBroker(id);

    expect(kindsOf(attendance).slice(3)).toEqual([
      ["send_back", "failed"],
      ["review", "done"],
      ["wait_broker", "running"],
    ]);
    expect(writes()).toHaveLength(4);

    await decide(id, { decision: "stop" });
  });

  test("A return refused at its first write changed nothing, and is offered again", async () => {
    await read(5, { mother: "" });
    source.state.formAnswers.verdict = { message: "Tab locked." };

    const { id } = await handOver(5);
    await goAhead(id, "announce");
    await goAhead(id, "send_back");

    let attendance = await until(
      id,
      (current) =>
        countOf(current, "send_back") === 2 &&
        lastStep(current).status === "waiting",
      "the return to be offered again",
    );
    expect(attendance.steps.at(-2)).toMatchObject({
      kind: "send_back",
      status: "failed",
      result: { untouched: true },
      error: {
        message:
          "O sistema de origem não recusou a aba da conferência: Tab locked.",
      },
    });
    expect(attendance.hold).toBeNull();

    // The source system takes it now
    source.state.formAnswers.verdict = null;
    await decide(id, { decision: "go", step_id: lastStep(attendance).id });
    attendance = await waitingForBroker(id);

    expect(attendance.contract_status).toBe("pending");
    expect(writes().at(-1)).toBe("return");

    await decide(id, { decision: "stop" });
  });

  test("What goes in the same field is one comment while it fits, and the spouse's has its own place", async () => {
    const spouse = sourcePerson(60, { mother: "", job: "" });
    await read(
      6,
      {
        // Two things with no place of their own in the form
        born: "",
        email: "",
        marital: "Married",
        regime: "Partial",
        linked: [{ document: spouse.document, role: LINKED.spouse }],
        files: [
          FILE.identity,
          FILE.addressProof,
          FILE.marriageCertificate,
          FILE.spouseIdentity,
        ],
      },
      [spouse],
    );

    const { id } = await handOver(6);
    await goAhead(id, "announce");
    let attendance = await waitingFor(id, "send_back");
    const other = { tab: "person", field: "name", label: "Person › Name" };
    const ofSpouse = {
      tab: "person",
      field: "marital",
      label: "Person › Marital status",
    };

    expect(attendance.steps[2].result.comments).toEqual([
      { ...other, text: "Preencher nascimento. Preencher e-mail." },
      // The two of the spouse pass the 60 characters of a comment: nothing is cut
      { ...ofSpouse, text: "Preencher profissão do cônjuge." },
      { ...ofSpouse, text: "Preencher nome da mãe do cônjuge." },
    ]);

    await goAhead(id, "send_back");
    attendance = await waitingForBroker(id);

    // One tab refused once, with its three comments, each with its request
    expect(writes().slice(2, 9)).toEqual([
      `verdict person: ${TAB_VERDICT.refused}`,
      "comment person/name: Preencher nascimento. Preencher e-mail.",
      "request #0 Person › Name: Preencher nascimento. Preencher e-mail.",
      "comment person/marital: Preencher profissão do cônjuge.",
      "request #1 Person › Marital status: Preencher profissão do cônjuge.",
      "comment person/marital: Preencher nome da mãe do cônjuge.",
      "request #2 Person › Marital status: Preencher nome da mãe do cônjuge.",
    ]);
    expect(attendance.contract_status).toBe("pending");

    await decide(id, { decision: "stop" });
  });

  test("Many fields of the spouse in blank are one thing to fix: one comment, one request, one line", async () => {
    const spouse = sourcePerson(70, {
      born: "",
      idNumber: "",
      idIssuer: "",
      mother: "",
      job: "",
    });
    await read(
      7,
      {
        mother: "",
        marital: "Married",
        regime: "Partial",
        linked: [{ document: spouse.document, role: LINKED.spouse }],
        files: [
          FILE.identity,
          FILE.addressProof,
          FILE.marriageCertificate,
          FILE.spouseIdentity,
        ],
      },
      [spouse],
    );

    const { id } = await handOver(7);
    await goAhead(id, "announce");
    let attendance = await waitingFor(id, "send_back");
    const whole = "preencher todo o cadastro do cônjuge";

    // The five fields of the spouse are said once, and none of them by its name
    expect(attendance.steps[2].result.fixes).toEqual([
      "preencher nome da mãe",
      whole,
    ]);
    expect(attendance.steps[2].result.comments).toEqual([
      {
        tab: "person",
        field: "mother",
        label: "Person › Mother",
        text: "Preencher nome da mãe.",
      },
      {
        tab: "person",
        field: "marital",
        label: "Person › Marital status",
        text: "Preencher todo o cadastro do cônjuge.",
      },
    ]);

    // Left out, the request in the chat is a short list too
    await decide(id, { decision: "skip", step_id: lastStep(attendance).id });
    attendance = await waitingFor(id, "ask_fix");
    expect(lastStep(attendance).text).toBe(
      [
        "Conferi o contrato e falta:",
        "- preencher nome da mãe",
        `- ${whole}`,
        "Consegue ajustar? Me avisa aqui que eu confiro de novo.",
      ].join("\n"),
    );
    expect(writes()).toEqual(["take", expect.stringMatching(/^chat: /)]);

    await decide(id, { decision: "stop" });
  });

  test("Left out by a person, the return gives way to the request in the chat", async () => {
    await read(3, { mother: "" });

    const { id } = await handOver(3);
    await goAhead(id, "announce");
    let attendance = await waitingFor(id, "send_back");
    await decide(id, { decision: "skip", step_id: lastStep(attendance).id });

    attendance = await waitingFor(id, "ask_fix");
    expect(lastStep(attendance).text).toBe(
      "Conferi o contrato e falta preencher nome da mãe. Consegue ajustar? Me avisa aqui que eu confiro de novo.",
    );
    expect(writes()).toEqual(["take", expect.stringMatching(/^chat: /)]);

    await decide(id, { decision: "stop" });
  });

  test("Writes nothing on a form that someone already decided on, nor when the broker has just written", async () => {
    await read(4, { mother: "" });

    const { id } = await handOver(4);
    await goAhead(id, "announce");
    let attendance = await waitingFor(id, "send_back");

    // A reviewer approved a tab of the form before the bot got to it
    source.state.reviewForms.set(4, {
      verdicts: new Map([["sale", TAB_VERDICT.approved]]),
      comments: [],
    });
    await decide(id, { decision: "go", step_id: lastStep(attendance).id });
    attendance = await until(
      id,
      (current) =>
        countOf(current, "send_back") === 2 &&
        lastStep(current).status === "waiting",
      "the return to be offered again",
    );
    expect(attendance.steps.at(-2)).toMatchObject({
      kind: "send_back",
      status: "refused",
      error: {
        message: expect.stringContaining(
          "já tem parecer ou comentário de alguém",
        ),
      },
    });

    // The form is as the bot expects it again, but the broker writes before the go-ahead
    source.state.reviewForms.delete(4);
    source.setChat(4, [
      ...(source.state.chats.get(4) ?? []),
      chatText(980_000, now(), { body: "O cliente desistiu da compra." }),
    ]);
    await decide(id, { decision: "go", step_id: lastStep(attendance).id });
    attendance = await until(
      id,
      (current) =>
        countOf(current, "send_back") === 3 &&
        lastStep(current).status === "waiting",
      "the return to be offered once more",
    );
    expect(attendance.steps.at(-2)).toMatchObject({
      kind: "send_back",
      status: "refused",
      result: { unheard: true },
    });
    expect(writes()).toEqual(["take", expect.stringMatching(/^chat: /)]);

    await decide(id, { decision: "stop" });
  });
});
