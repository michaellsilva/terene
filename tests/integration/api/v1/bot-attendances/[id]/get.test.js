import database from "#infra/database.js";
import authorization from "#models/authorization.js";
import orchestrator from "#tests/orchestrator.js";
import seed from "#tests/seed.js";

const BETA = { code: "20", name: "Cidade Beta" };
const NOT_FOUND = {
  name: "NotFoundError",
  message: "Atendimento do bot não encontrado.",
  action: "Verifique se o id do atendimento está certo.",
  status_code: 404,
};

let id;

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();

  const readingId = await seed.insertDoneReading({ cities: [seed.CITY, BETA] });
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
  await database.query("TRUNCATE bot_attendances, bot_attendance_steps;");
  id = await seed.insertBotAttendance(21, {
    verdict: "pendency",
    reasons: [{ kind: "request", subject: "address_proof" }],
    steps: [
      { kind: "take", status: "done" },
      { kind: "announce", status: "done", text: "Olá!" },
      { kind: "review", status: "done", result: { verdict: "pendency" } },
      { kind: "ask_fix", status: "skipped", text: "Falta o comprovante." },
    ],
  });
});

async function get(attendanceId, options) {
  return fetch(
    `${orchestrator.origin}/api/v1/bot-attendances/${attendanceId}`,
    options,
  );
}

describe("GET /api/v1/bot-attendances/[id]", () => {
  describe("Anonymous user", () => {
    test("Is refused without the feature", async () => {
      const response = await get(id);

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("read:audit"),
      );
    });
  });

  describe("Administrator", () => {
    test("Sees where the bot stopped and what a person may decide", async () => {
      const response = await get(id, await orchestrator.asAdministrator());

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        id,
        status: "open",
        source_code: 21,
        verdict: "pendency",
        reasons: [{ kind: "request", subject: "address_proof" }],
        hold: "review",
        options: ["review", "ask", "release", "stop"],
        steps: [
          { kind: "take", status: "done" },
          { kind: "announce", status: "done", text: "Olá!" },
          { kind: "review", status: "done", result: { verdict: "pendency" } },
          { kind: "ask_fix", status: "skipped" },
        ],
      });
    });

    test("With an id that is not one, or of no attendance", async () => {
      for (const unknown of ["abc", "00000000-0000-4000-8000-000000000000"]) {
        const response = await get(
          unknown,
          await orchestrator.asAdministrator(),
        );

        expect(response.status).toBe(404);
        expect(await response.json()).toEqual(NOT_FOUND);
      }
    });

    test("Of a city the account does not see, as if it were not there", async () => {
      const { cookie } = await orchestrator.createAuthenticatedUser({
        features: authorization.features.privileged,
        cities: ["10"],
      });

      const response = await get(id, { headers: { cookie } });

      expect(response.status).toBe(404);
      expect(await response.json()).toEqual(NOT_FOUND);
    });
  });
});
