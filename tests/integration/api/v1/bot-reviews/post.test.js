import authorization from "#models/authorization.js";
import database from "#infra/database.js";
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
      "pending",
    ],
    [
      2,
      "Residencial Alfa",
      "QD 01 LT 02",
      "Corretor Um",
      "Atendente Ana",
      "in_review",
    ],
    [
      3,
      "Residencial Alfa",
      "QD 01 LT 03",
      "Corretor Um",
      "Atendente Ana",
      "approved",
    ],
    // Others on their way, to fill the queue
    ...Array.from({ length: 99 }, (_, index) => [
      100 + index,
      "Residencial Alfa",
      `QD 09 LT ${index + 1}`,
      "Corretor Um",
      "Atendente Ana",
      "in_review",
    ]),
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
        "pending",
      ],
    ],
    { city: BETA },
  );
});

beforeEach(async () => {
  await database.query(
    "TRUNCATE bot_reviews, bot_attendances, bot_attendance_steps;",
  );
});

async function post(body, options) {
  return fetch(`${orchestrator.origin}/api/v1/bot-reviews`, {
    ...options,
    method: "POST",
    headers: { "Content-Type": "application/json", ...options?.headers },
    body: JSON.stringify(body),
  });
}

async function queued() {
  const { rows } = await database.query(`
    SELECT contracts.source_code, bot_reviews.status, bot_reviews.user_id IS NOT NULL AS asked_by
    FROM bot_reviews JOIN contracts ON contracts.id = bot_reviews.contract_id
    ORDER BY contracts.source_code;
  `);
  return rows.map((row) => ({ ...row, source_code: Number(row.source_code) }));
}

describe("POST /api/v1/bot-reviews", () => {
  describe("Anonymous user", () => {
    test("Is refused without the feature", async () => {
      const response = await post({ source_codes: [1] });
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("create:bot_review"),
      );
    });
  });

  describe("User who may search but is not an administrator", () => {
    test("Is refused", async () => {
      const response = await post(
        { source_codes: [1] },
        await orchestrator.asOperator(),
      );
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("create:bot_review"),
      );
    });
  });

  describe("Administrator", () => {
    test("Without the codes of the contracts", async () => {
      for (const body of [{}, { source_codes: [] }, { source_codes: ["a"] }]) {
        const response = await post(body, await orchestrator.asAdministrator());

        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({
          name: "ValidationError",
          message: "Informe os códigos dos contratos em source_codes.",
          action: 'Envie, por exemplo, { "source_codes": [1234, 1235] }.',
          status_code: 400,
        });
      }
    });

    test("With more contracts than one click sends", async () => {
      const response = await post(
        { source_codes: Array.from({ length: 51 }, (_, index) => index + 1) },
        await orchestrator.asAdministrator(),
      );

      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        message: "Mande no máximo 50 contratos de cada vez para o bot.",
      });
    });

    test("With a contract that is not on its way, or that no reading saw", async () => {
      const response = await post(
        { source_codes: [1, 3, 999] },
        await orchestrator.asAdministrator(),
      );

      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({
        name: "NotFoundError",
        message: "Contrato não encontrado entre os em andamento: 3, 999.",
        action:
          "O bot confere os contratos em andamento da última leitura. Confira os códigos.",
        status_code: 404,
      });
      expect(await queued()).toEqual([]);
    });

    test("Sends the contracts to the bot's queue, and wakes the worker", async () => {
      const response = await post(
        { source_codes: [2, 1, 2] },
        await orchestrator.asAdministrator(),
      );

      expect(response.status).toBe(201);
      expect(await response.json()).toEqual({ queued: 2, already: 0 });
      expect(await queued()).toEqual([
        { source_code: 1, status: "queued", asked_by: true },
        { source_code: 2, status: "queued", asked_by: true },
      ]);

      const jobs = await database.query(
        "SELECT count(*)::int AS count FROM pgboss.job WHERE name = 'bot-reviews';",
      );
      expect(jobs.rows[0].count).toBeGreaterThan(0);
    });

    test("Finds the contracts already waiting instead of sending them twice", async () => {
      await post({ source_codes: [1] }, await orchestrator.asAdministrator());

      const response = await post(
        { source_codes: [1, 2] },
        await orchestrator.asAdministrator(),
      );

      expect(response.status).toBe(201);
      expect(await response.json()).toEqual({ queued: 1, already: 1 });

      const again = await post(
        { source_codes: [1, 2] },
        await orchestrator.asAdministrator(),
      );

      expect(again.status).toBe(200);
      expect(await again.json()).toEqual({ queued: 0, already: 2 });
      expect((await queued()).map(({ source_code: code }) => code)).toEqual([
        1, 2,
      ]);
    });

    test("Sends a contract again once its last check ended", async () => {
      await post({ source_codes: [1] }, await orchestrator.asAdministrator());
      await database.query(
        "UPDATE bot_reviews SET status = 'done', finished_at = now();",
      );

      const response = await post(
        { source_codes: [1] },
        await orchestrator.asAdministrator(),
      );

      expect(response.status).toBe(201);
      expect(await queued()).toEqual([
        { source_code: 1, status: "done", asked_by: true },
        { source_code: 1, status: "queued", asked_by: true },
      ]);
    });

    test("From a contract's menu, leaves alone a contract checked in the last 10 minutes", async () => {
      await post(
        { source_codes: [1, 2] },
        await orchestrator.asAdministrator(),
      );
      // 1 was checked a moment ago; 2, a quarter of an hour ago
      await database.query(`
        UPDATE bot_reviews SET status = 'done', finished_at = CASE
          WHEN contract_id = (SELECT id FROM contracts WHERE source_code = 1) THEN now()
          ELSE now() - interval '15 minutes'
        END;
      `);

      const response = await post(
        { source_codes: [1, 2], reuse_recent: true },
        await orchestrator.asAdministrator(),
      );

      expect(response.status).toBe(201);
      expect(await response.json()).toEqual({ queued: 1, already: 1 });
      expect(await queued()).toEqual([
        { source_code: 1, status: "done", asked_by: true },
        { source_code: 2, status: "done", asked_by: true },
        { source_code: 2, status: "queued", asked_by: true },
      ]);

      // From the bot's page, the contract checked a moment ago goes again
      const fromPage = await post(
        { source_codes: [1] },
        await orchestrator.asAdministrator(),
      );
      expect(await fromPage.json()).toEqual({ queued: 1, already: 0 });
    });

    test("With the queue full", async () => {
      // The queue holds 100 contracts at most, and 99 others are waiting
      await database.query(`
        INSERT INTO bot_reviews (contract_id, status)
        SELECT id, 'queued' FROM contracts WHERE source_code BETWEEN 100 AND 198;
      `);

      const refused = await post(
        { source_codes: [1, 2] },
        await orchestrator.asAdministrator(),
      );

      expect(refused.status).toBe(400);
      expect(await refused.json()).toEqual({
        name: "ValidationError",
        message: "A fila do bot tem 99 contratos e cabem 100.",
        action: "Espere a fila andar ou mande menos contratos.",
        status_code: 400,
      });

      const sent = await post(
        { source_codes: [1] },
        await orchestrator.asAdministrator(),
      );
      expect(sent.status).toBe(201);
    });
  });

  describe("Administrator limited to some cities", () => {
    test("Does not find a contract of a city it does not see", async () => {
      const { cookie } = await orchestrator.createAuthenticatedUser({
        features: authorization.features.privileged,
        cities: ["20"],
      });

      const refused = await post(
        { source_codes: [1] },
        { headers: { cookie } },
      );
      expect(refused.status).toBe(404);

      const sent = await post({ source_codes: [21] }, { headers: { cookie } });
      expect(sent.status).toBe(201);
      expect(await queued()).toEqual([
        { source_code: 21, status: "queued", asked_by: true },
      ]);
    });
  });
});
