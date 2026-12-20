import database from "#infra/database.js";
import authorization from "#models/authorization.js";
import orchestrator from "#tests/orchestrator.js";
import seed from "#tests/seed.js";

const BETA = { code: "20", name: "Cidade Beta" };

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();

  const readingId = await seed.insertDoneReading({ cities: [seed.CITY, BETA] });
  await seed.insertContracts(readingId, [
    [
      1,
      "Residencial Alfa",
      "QD 01 LT 01",
      "Corretor Um",
      "Atendente Ana",
      "awaiting",
    ],
    [
      2,
      "Residencial Alfa",
      "QD 01 LT 02",
      "Corretor Um",
      "Robô de Testes",
      "approved",
    ],
  ]);
  await seed.insertContracts(
    readingId,
    [
      [
        21,
        "Jardim Beta",
        "QD 02 LT 01",
        "Corretor Dois",
        "Robô de Testes",
        "in_review",
      ],
    ],
    { city: BETA },
  );
});

beforeEach(async () => {
  await database.query("TRUNCATE bot_attendances, bot_attendance_steps;");
});

async function get(options) {
  return fetch(`${orchestrator.origin}/api/v1/bot-attendances`, options);
}

describe("GET /api/v1/bot-attendances", () => {
  describe("Anonymous user", () => {
    test("Is refused without the feature", async () => {
      const response = await get();

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("read:audit"),
      );
    });
  });

  describe("User who may search but is not an administrator", () => {
    test("Is refused", async () => {
      const response = await get(await orchestrator.asOperator());

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("read:audit"),
      );
    });
  });

  describe("Administrator", () => {
    test("With nothing attended yet", async () => {
      const response = await get(await orchestrator.asAdministrator());

      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({
        open: null,
        busy_elsewhere: false,
        recent: [],
      });
    });

    test("With the contract the bot has, step by step, and one it attended", async () => {
      await seed.insertBotAttendance(2, {
        status: "done",
        verdict: "approve",
        steps: [
          { kind: "take", status: "done" },
          { kind: "approve", status: "done" },
        ],
      });
      const id = await seed.insertBotAttendance(21, {
        steps: [
          {
            kind: "take",
            status: "done",
            result: { status_after: "in_review", integrated: true },
          },
          { kind: "announce", status: "waiting", text: "Olá!" },
        ],
      });

      const body = await (
        await get(await orchestrator.asAdministrator())
      ).json();

      expect(body.open).toEqual({
        id,
        status: "open",
        source_code: 21,
        city: "Cidade Beta",
        development: "Jardim Beta",
        identifier: "QD 02 LT 01",
        block: "02",
        lot: "01",
        broker: "Corretor Dois",
        reviewer: "Robô de Testes",
        contract_status: "in_review",
        signature_state: "unchecked",
        integrated: true,
        integrates: false,
        verdict: null,
        reasons: null,
        last_message: null,
        noticed_at: null,
        notices: 0,
        hold: null,
        options: ["go", "skip", "release", "stop"],
        error: null,
        steps: [
          {
            id: expect.any(String),
            kind: "take",
            status: "done",
            text: null,
            result: { status_after: "in_review", integrated: true },
            error: null,
            due_at: null,
            created_at: expect.any(String),
            started_at: null,
            finished_at: expect.any(String),
          },
          {
            id: expect.any(String),
            kind: "announce",
            status: "waiting",
            text: "Olá!",
            result: null,
            error: null,
            due_at: null,
            created_at: expect.any(String),
            started_at: null,
            finished_at: null,
          },
        ],
        created_at: expect.any(String),
        finished_at: null,
      });
      expect(body.busy_elsewhere).toBe(false);
      expect(body.recent).toEqual([
        expect.objectContaining({
          source_code: 2,
          status: "done",
          verdict: "approve",
          hold: null,
          options: [],
          finished_at: expect.any(String),
        }),
      ]);
    });

    test("Says the bot is busy with a contract of a city the account does not see, without showing it", async () => {
      await seed.insertBotAttendance(21);
      const { cookie } = await orchestrator.createAuthenticatedUser({
        features: authorization.features.privileged,
        cities: ["10"],
      });

      const body = await (await get({ headers: { cookie } })).json();

      expect(body).toEqual({ open: null, busy_elsewhere: true, recent: [] });
    });

    test("Shows the attendant only to who sees the attendants", async () => {
      await seed.insertBotAttendance(21);
      const { cookie } = await orchestrator.createAuthenticatedUser({
        features: authorization.features.privileged.filter(
          (feature) => feature !== "read:reviewer",
        ),
      });

      const body = await (await get({ headers: { cookie } })).json();

      expect(body.open.source_code).toBe(21);
      expect(body.open).not.toHaveProperty("reviewer");
    });
  });
});
