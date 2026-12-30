import database from "#infra/database.js";
import orchestrator from "#tests/orchestrator.js";
import seed from "#tests/seed.js";

const GREETING = "Olá! Iniciei a conferência deste contrato.";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();

  const readingId = await seed.insertDoneReading();
  await seed.insertContracts(readingId, [
    [
      1,
      "Residencial Alfa",
      "QD 01 LT 01",
      "Corretor Um",
      "Robô de Testes",
      "in_review",
      "not_sent",
    ],
  ]);
});

beforeEach(async () => {
  await database.query("TRUNCATE bot_attendances, bot_attendance_steps;");
});

// The bot took the contract and waits for the go-ahead to write in its chat
async function waitingToAnnounce() {
  return seed.insertBotAttendance(1, {
    steps: [
      { kind: "take", status: "done" },
      { kind: "announce", status: "waiting", text: GREETING },
    ],
  });
}

// The bot checked the contract, found something to fix and waits for the go-ahead to ask the broker
async function waitingToAskFix() {
  return seed.insertBotAttendance(1, {
    verdict: "pendency",
    steps: [
      { kind: "take", status: "done" },
      { kind: "announce", status: "done", text: GREETING },
      {
        kind: "review",
        status: "done",
        result: { verdict: "pendency", fixes: ["preencher nome da mãe"] },
      },
      { kind: "ask_fix", status: "waiting", text: "Falta o nome da mãe." },
    ],
  });
}

// The bot checked the contract, found nothing to fix and waits for the go-ahead to approve it
async function waitingToApprove() {
  return seed.insertBotAttendance(1, {
    verdict: "approve",
    steps: [
      { kind: "take", status: "done" },
      { kind: "announce", status: "done", text: GREETING },
      {
        kind: "review",
        status: "done",
        result: { verdict: "approve", fixes: [] },
      },
      { kind: "approve", status: "waiting" },
    ],
  });
}

async function post(id, body, options) {
  return fetch(
    `${orchestrator.origin}/api/v1/bot-attendances/${id}/decisions`,
    {
      ...options,
      method: "POST",
      headers: { "Content-Type": "application/json", ...options?.headers },
      body: JSON.stringify(body),
    },
  );
}

async function stepsOf(id) {
  const { rows } = await database.query({
    text: "SELECT kind, status, text, decided_by IS NOT NULL AS decided FROM bot_attendance_steps WHERE attendance_id = $1 ORDER BY position;",
    values: [id],
  });
  return rows;
}

async function lastStepId(id) {
  const { rows } = await database.query({
    text: "SELECT id FROM bot_attendance_steps WHERE attendance_id = $1 ORDER BY position DESC LIMIT 1;",
    values: [id],
  });
  return rows[0].id;
}

describe("POST /api/v1/bot-attendances/[id]/decisions", () => {
  describe("Anonymous user", () => {
    test("Is refused without the feature", async () => {
      const id = await waitingToAnnounce();
      const response = await post(id, { decision: "stop" });

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("read:audit"),
      );
    });
  });

  describe("Administrator who may not change contracts", () => {
    test("Is refused", async () => {
      const id = await waitingToAnnounce();
      const response = await post(
        id,
        { decision: "stop" },
        await orchestrator.asAdministrator(),
      );

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("create:contract_action"),
      );
      expect((await stepsOf(id)).at(-1).status).toBe("waiting");
    });
  });

  describe("Administrator who may change contracts", () => {
    test("Lets the step go ahead with the message as the person left it", async () => {
      const id = await waitingToAnnounce();

      const response = await post(
        id,
        {
          decision: "go",
          step_id: await lastStepId(id),
          text: "  Comecei a conferência.  ",
        },
        await orchestrator.asWritingAdministrator(),
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        status: "open",
        options: ["stop"],
      });
      expect(await stepsOf(id)).toEqual([
        { kind: "take", status: "done", text: null, decided: false },
        {
          kind: "announce",
          status: "queued",
          text: "Comecei a conferência.",
          decided: true,
        },
      ]);
    });

    test("Refuses a message that is empty or too long", async () => {
      const id = await waitingToAnnounce();

      for (const text of ["   ", "a".repeat(1001)]) {
        const response = await post(
          id,
          { decision: "go", step_id: await lastStepId(id), text },
          await orchestrator.asWritingAdministrator(),
        );

        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({
          message: "A mensagem do chat precisa ter de 1 a 1000 caracteres.",
        });
      }

      expect((await stepsOf(id)).at(-1).status).toBe("waiting");
    });

    test("Refuses a go-ahead for a step that is no longer the one waiting", async () => {
      const id = await waitingToAnnounce();

      const response = await post(
        id,
        {
          decision: "go",
          step_id: "00000000-0000-4000-8000-000000000000",
        },
        await orchestrator.asWritingAdministrator(),
      );

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        name: "ValidationError",
        message: "O passo mudou desde que a tela foi aberta.",
        action: "Recarregue a página para ver em que passo o bot está.",
        status_code: 400,
      });
    });

    test("Skips the message, and the bot goes on to check the contract by itself", async () => {
      const id = await waitingToAnnounce();

      const response = await post(
        id,
        { decision: "skip", step_id: await lastStepId(id) },
        await orchestrator.asWritingAdministrator(),
      );

      expect(response.status).toBe(200);
      expect(await stepsOf(id)).toEqual([
        { kind: "take", status: "done", text: null, decided: false },
        { kind: "announce", status: "skipped", text: GREETING, decided: true },
        { kind: "review", status: "queued", text: null, decided: false },
      ]);
    });

    test("Told that a person already asked the broker, drops its own message and waits for the answer", async () => {
      const id = await waitingToAskFix();

      const response = await post(
        id,
        { decision: "asked", step_id: await lastStepId(id) },
        await orchestrator.asWritingAdministrator(),
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        hold: null,
        options: ["review", "ask", "release", "stop"],
      });
      expect((await stepsOf(id)).slice(-2)).toEqual([
        { kind: "ask_fix", status: "skipped", text: null, decided: true },
        { kind: "wait_broker", status: "running", text: null, decided: false },
      ]);
    });

    test("Told so after a notice of the contract came, checks it again right away: the answer may be there", async () => {
      const id = await waitingToAskFix();
      // The bot asked for the go-ahead a minute ago, and the notice came after that
      await database.query({
        text: "UPDATE bot_attendance_steps SET created_at = now() - interval '1 minute' WHERE attendance_id = $1 AND kind = 'ask_fix';",
        values: [id],
      });
      await database.query({
        text: "UPDATE bot_attendances SET noticed_at = now(), notices = 1 WHERE id = $1;",
        values: [id],
      });

      const response = await post(
        id,
        { decision: "asked", step_id: await lastStepId(id) },
        await orchestrator.asWritingAdministrator(),
      );

      expect(response.status).toBe(200);
      expect((await stepsOf(id)).slice(-2)).toEqual([
        { kind: "ask_fix", status: "skipped", text: null, decided: true },
        { kind: "review", status: "queued", text: null, decided: true },
      ]);
    });

    test("Skipping the request, with nobody having asked, still stops the bot for a person", async () => {
      const id = await waitingToAskFix();

      const response = await post(
        id,
        { decision: "skip", step_id: await lastStepId(id) },
        await orchestrator.asWritingAdministrator(),
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        hold: "review",
        options: ["review", "ask", "release", "stop"],
      });
    });

    test("Sends the broker a request in the person's own words, in the place of the approval that waited", async () => {
      const id = await waitingToApprove();

      const response = await post(
        id,
        { decision: "ask", text: "  Falta corrigir a data do casamento.  " },
        await orchestrator.asWritingAdministrator(),
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        status: "open",
        options: ["stop"],
      });
      expect((await stepsOf(id)).slice(-2)).toEqual([
        { kind: "approve", status: "skipped", text: null, decided: true },
        {
          kind: "ask_broker",
          status: "queued",
          text: "Falta corrigir a data do casamento.",
          decided: true,
        },
      ]);
    });

    test("Refuses a request of the person's without words, and the approval goes on waiting", async () => {
      const id = await waitingToApprove();

      for (const text of [undefined, "   ", "a".repeat(1001)]) {
        const response = await post(
          id,
          { decision: "ask", text },
          await orchestrator.asWritingAdministrator(),
        );

        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({
          message: "A mensagem do chat precisa ter de 1 a 1000 caracteres.",
        });
      }

      expect((await stepsOf(id)).at(-1)).toMatchObject({
        kind: "approve",
        status: "waiting",
      });
    });

    test("Takes no request of the person's while the bot's own waits for the go-ahead: its words can be changed", async () => {
      const id = await waitingToAskFix();

      const response = await post(
        id,
        { decision: "ask", text: "Falta a certidão." },
        await orchestrator.asWritingAdministrator(),
      );

      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        message:
          '"Pedir correção" não vale para o atendimento como está agora.',
      });
      expect((await stepsOf(id)).at(-1)).toMatchObject({
        kind: "ask_fix",
        status: "waiting",
      });
    });

    test("Refuses a decision that does not fit the attendance as it is", async () => {
      const id = await waitingToAnnounce();

      for (const [body, message] of [
        [
          { decision: "dance" },
          "Informe a decisão em decision: go, skip, asked, ask, review, look, bill, release, stop.",
        ],
        [
          { decision: "look" },
          '"Olhar as assinaturas de novo" não vale para o atendimento como está agora.',
        ],
        // Only the request for a correction may have been made by a person already
        [
          { decision: "asked", step_id: await lastStepId(id) },
          '"Já pedi" não vale para o atendimento como está agora.',
        ],
        // A person only adds a request of their own once the bot checked the contract
        [
          { decision: "ask", text: "Falta a certidão." },
          '"Pedir correção" não vale para o atendimento como está agora.',
        ],
      ]) {
        const response = await post(
          id,
          body,
          await orchestrator.asWritingAdministrator(),
        );

        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ message });
      }
    });

    test("Gives the contract back to the queue: what waited is left out", async () => {
      const id = await waitingToAnnounce();

      const response = await post(
        id,
        { decision: "release" },
        await orchestrator.asWritingAdministrator(),
      );

      expect(response.status).toBe(200);
      expect(await stepsOf(id)).toEqual([
        { kind: "take", status: "done", text: null, decided: false },
        { kind: "announce", status: "skipped", text: GREETING, decided: true },
        { kind: "release", status: "queued", text: null, decided: true },
      ]);
    });

    test("Leaves the contract the bot picked to the reviewers", async () => {
      const id = await seed.insertBotAttendance(1, {
        scheduled: true,
        steps: [{ kind: "take", status: "waiting" }],
      });

      const response = await post(
        id,
        { decision: "skip", step_id: await lastStepId(id) },
        await orchestrator.asWritingAdministrator(),
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        status: "passed",
        options: [],
      });
    });

    test("Checks again without waiting for the broker any longer", async () => {
      const id = await seed.insertBotAttendance(1, {
        parked: true,
        steps: [
          { kind: "take", status: "done" },
          { kind: "ask_fix", status: "done", text: "Falta a certidão." },
          { kind: "wait_broker", status: "running" },
        ],
      });

      const response = await post(
        id,
        { decision: "review" },
        await orchestrator.asWritingAdministrator(),
      );

      expect(response.status).toBe(200);
      expect((await stepsOf(id)).slice(-2)).toEqual([
        { kind: "wait_broker", status: "skipped", text: null, decided: true },
        { kind: "review", status: "queued", text: null, decided: true },
      ]);
    });

    test("Ends an attendance whose contract the bot already approved as done, without the bill", async () => {
      const id = await seed.insertBotAttendance(1, {
        parked: true,
        steps: [
          { kind: "take", status: "done", result: { bills: true } },
          { kind: "approve", status: "done" },
          { kind: "notify_approved", status: "done", text: "Aprovado!" },
          {
            kind: "find_bill",
            status: "done",
            result: { integrated: true, installment: null },
          },
        ],
      });

      const response = await post(
        id,
        { decision: "stop" },
        await orchestrator.asWritingAdministrator(),
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ status: "done" });
    });

    test("Stops the bot, and nothing more can be decided", async () => {
      const id = await waitingToAnnounce();

      const response = await post(
        id,
        { decision: "stop" },
        await orchestrator.asWritingAdministrator(),
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        status: "stopped",
        options: [],
        finished_at: expect.any(String),
      });

      const again = await post(
        id,
        { decision: "stop" },
        await orchestrator.asWritingAdministrator(),
      );
      expect(again.status).toBe(400);
      expect(await again.json()).toMatchObject({
        message: "Este atendimento já terminou.",
      });
    });
  });
});
