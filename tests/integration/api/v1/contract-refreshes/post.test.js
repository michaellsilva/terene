import authorization from "#models/authorization.js";
import orchestrator from "#tests/orchestrator.js";
import seed from "#tests/seed.js";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

async function post(body) {
  return fetch(
    `${orchestrator.origin}/api/v1/contract-refreshes`,
    await orchestrator.asOperator({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

describe("POST /api/v1/contract-refreshes", () => {
  describe("Anonymous user", () => {
    test("Is refused without the feature", async () => {
      const response = await fetch(
        `${orchestrator.origin}/api/v1/contract-refreshes`,
        { method: "POST" },
      );
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("create:contract_refresh"),
      );
    });
  });

  describe("Default user", () => {
    test("Without the contract's code", async () => {
      const response = await post({});
      expect(response.status).toBe(400);

      expect(await response.json()).toEqual({
        name: "ValidationError",
        message: "Informe o código do contrato em source_code.",
        action: 'Envie, por exemplo, { "source_code": 1234 }.',
        status_code: 400,
      });
    });

    test("With a contract no reading has seen", async () => {
      const response = await post({ source_code: 999 });
      expect(response.status).toBe(404);

      expect(await response.json()).toEqual({
        name: "NotFoundError",
        message: "Contrato não encontrado.",
        action:
          "Confira o código: o contrato precisa ter aparecido numa leitura.",
        status_code: 404,
      });
    });

    describe("With a contract of the latest reading", () => {
      let firstId;

      beforeAll(async () => {
        const readingId = await seed.insertDoneReading({
          at: "2026-12-01T16:00:00Z",
        });
        await seed.insertContracts(readingId, [
          [
            7,
            "Residencial Alfa",
            "QD 1 LT 7",
            "Ana Corretora",
            "Bia Atendente",
            "pending",
          ],
        ]);
      });

      test("Queues a refresh for the worker", async () => {
        const response = await post({ source_code: 7 });
        expect(response.status).toBe(201);

        const responseBody = await response.json();
        firstId = responseBody.id;

        expect(responseBody).toEqual({
          id: responseBody.id,
          source_code: 7,
          status: "queued",
          status_before: null,
          status_after: null,
          error: null,
          created_at: responseBody.created_at,
          started_at: null,
          finished_at: null,
        });
        expect(responseBody.id).toMatch(
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
        );
        expect(Date.parse(responseBody.created_at)).not.toBeNaN();
      });

      test("Returns the refresh already queued for the contract instead of a second one", async () => {
        const response = await post({ source_code: "7" });
        expect(response.status).toBe(200);

        const responseBody = await response.json();

        expect(responseBody).toMatchObject({
          id: firstId,
          source_code: 7,
          status: "queued",
        });
      });
    });
  });

  describe("User who may not search", () => {
    test("Is refused", async () => {
      const { cookie } = await orchestrator.createAuthenticatedUser();

      const response = await fetch(
        `${orchestrator.origin}/api/v1/contract-refreshes`,
        {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ source_code: 7 }),
        },
      );
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("create:contract_refresh"),
      );
    });
  });

  describe("User limited to some cities", () => {
    test("Does not find a contract of a city it does not see", async () => {
      const { cookie } = await orchestrator.createAuthenticatedUser({
        features: authorization.features.search,
        cities: ["20"],
      });

      const response = await fetch(
        `${orchestrator.origin}/api/v1/contract-refreshes`,
        {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ source_code: 7 }),
        },
      );
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({
        name: "NotFoundError",
        message: "Contrato não encontrado.",
        action:
          "Confira o código: o contrato precisa ter aparecido numa leitura.",
        status_code: 404,
      });
    });
  });
});
