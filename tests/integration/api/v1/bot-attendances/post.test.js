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
      "Atendente Ana",
      "awaiting",
    ],
    [
      3,
      "Residencial Alfa",
      "QD 01 LT 03",
      "Corretor Um",
      "Atendente Ana",
      "in_review",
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
        "Atendente Bia",
        "awaiting",
      ],
    ],
    { city: BETA },
  );
});

beforeEach(async () => {
  await database.query("TRUNCATE bot_attendances, bot_attendance_steps;");
});

async function post(body, options) {
  return fetch(`${orchestrator.origin}/api/v1/bot-attendances`, {
    ...options,
    method: "POST",
    headers: { "Content-Type": "application/json", ...options?.headers },
    body: JSON.stringify(body),
  });
}

async function attendances() {
  const { rows } = await database.query(`
    SELECT contracts.source_code, bot_attendances.status, bot_attendances.user_id IS NOT NULL AS asked_by,
      (SELECT json_agg(json_build_object('kind', kind, 'status', status, 'decided', decided_by IS NOT NULL))
       FROM bot_attendance_steps WHERE attendance_id = bot_attendances.id) AS steps
    FROM bot_attendances JOIN contracts ON contracts.id = bot_attendances.contract_id
    ORDER BY bot_attendances.created_at;
  `);
  return rows.map((row) => ({ ...row, source_code: Number(row.source_code) }));
}

describe("POST /api/v1/bot-attendances", () => {
  describe("Anonymous user", () => {
    test("Is refused without the feature", async () => {
      const response = await post({ source_code: 1 });

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("read:audit"),
      );
    });
  });

  describe("Administrator who may not change contracts", () => {
    test("Is refused", async () => {
      const response = await post(
        { source_code: 1 },
        await orchestrator.asAdministrator(),
      );

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("create:contract_action"),
      );
      expect(await attendances()).toEqual([]);
    });
  });

  describe("Account that may change contracts but does not see the bot", () => {
    test("Is refused", async () => {
      const response = await post(
        { source_code: 1 },
        await orchestrator.asApprover(),
      );

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("read:audit"),
      );
    });
  });

  describe("Administrator who may change contracts", () => {
    test("Without the code of the contract", async () => {
      for (const body of [{}, { source_code: "a" }, { source_code: -1 }]) {
        const response = await post(
          body,
          await orchestrator.asWritingAdministrator(),
        );

        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({
          name: "ValidationError",
          message: "Informe o código do contrato em source_code.",
          action: 'Envie, por exemplo, { "source_code": 1234 }.',
          status_code: 400,
        });
      }
    });

    test("With a contract no reading saw, or of a city the account does not see", async () => {
      const { cookie } = await orchestrator.createAuthenticatedUser({
        features: [
          ...authorization.features.privileged,
          ...authorization.features.write,
        ],
        cities: ["10"],
      });

      for (const [code, options] of [
        [999, await orchestrator.asWritingAdministrator()],
        [21, { headers: { cookie } }],
      ]) {
        const response = await post({ source_code: code }, options);

        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({
          name: "NotFoundError",
          message: "Contrato não encontrado.",
          action: "Verifique se o código do contrato está certo.",
          status_code: 404,
        });
      }

      expect(await attendances()).toEqual([]);
    });

    test("With a contract that is not awaiting review", async () => {
      const response = await post(
        { source_code: 3 },
        await orchestrator.asWritingAdministrator(),
      );

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        name: "ValidationError",
        message:
          "O bot só assume um contrato Aguardando conferência, e este está Em conferência.",
        action: "Recarregue a página para ver os contratos como estão agora.",
        status_code: 400,
      });
    });

    test("Hands the contract to the bot, with the first step on its way, and wakes the worker", async () => {
      const response = await post(
        { source_code: 1 },
        await orchestrator.asWritingAdministrator(),
      );

      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({
        id: expect.any(String),
        status: "open",
        source_code: 1,
        contract_status: "awaiting",
        options: ["stop"],
        steps: [{ kind: "take", status: "queued" }],
      });
      expect(await attendances()).toEqual([
        {
          source_code: 1,
          status: "open",
          asked_by: true,
          steps: [{ kind: "take", status: "queued", decided: true }],
        },
      ]);

      const jobs = await database.query(
        "SELECT count(*)::int AS count FROM pgboss.job WHERE name = 'bot-attendances';",
      );
      expect(jobs.rows[0].count).toBeGreaterThan(0);
    });

    test("A second click on the same contract finds the first, and another contract waits for it to end", async () => {
      const first = await post(
        { source_code: 1 },
        await orchestrator.asWritingAdministrator(),
      );
      const { id } = await first.json();

      const again = await post(
        { source_code: 1 },
        await orchestrator.asWritingAdministrator(),
      );
      expect(again.status).toBe(200);
      expect((await again.json()).id).toBe(id);

      const other = await post(
        { source_code: 2 },
        await orchestrator.asWritingAdministrator(),
      );
      expect(other.status).toBe(400);
      expect(await other.json()).toEqual({
        name: "ValidationError",
        message: "O bot já está com um contrato.",
        action:
          "Ele confere um contrato de cada vez: decida o que ele espera, ou pare o atendimento em andamento.",
        status_code: 400,
      });

      // Once it ends, the next one goes
      await database.query(
        "UPDATE bot_attendances SET status = 'stopped', finished_at = now();",
      );
      const next = await post(
        { source_code: 2 },
        await orchestrator.asWritingAdministrator(),
      );
      expect(next.status).toBe(201);
      expect(
        (await attendances()).map(({ source_code: code }) => code),
      ).toEqual([1, 2]);
    });

    test("A contract that waits for the signatures does not hold up the next one", async () => {
      await seed.insertBotAttendance(3, {
        parked: true,
        steps: [
          { kind: "take", status: "done" },
          { kind: "wait_broker", status: "running" },
        ],
      });

      const response = await post(
        { source_code: 2 },
        await orchestrator.asWritingAdministrator(),
      );

      expect(response.status).toBe(201);
    });

    test("Refuses a contract past the day's limit", async () => {
      await database.query(`
        INSERT INTO source_usage (day, kind, count, daily_limit)
        VALUES ((now() AT TIME ZONE 'America/Sao_Paulo')::date, 'bot_contract', 5, 5);
      `);
      const response = await post(
        { source_code: 2 },
        await orchestrator.asWritingAdministrator(),
      );
      await database.query("TRUNCATE source_usage;");

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        name: "ValidationError",
        message: "O bot já assumiu 5 contratos hoje, o limite do dia.",
        action: "Deixe o contrato com ele amanhã, ou com um conferente.",
        status_code: 400,
      });
      expect(await attendances()).toEqual([]);
    });
  });
});
