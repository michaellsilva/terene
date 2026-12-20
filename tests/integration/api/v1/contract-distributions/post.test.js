import database from "#infra/database.js";
import authorization from "#models/authorization.js";
import distributionSeed from "#tests/distribution-seed.js";
import orchestrator from "#tests/orchestrator.js";

const { PAULA, RAFAEL, ERICA, SILVIO, NEIDE, BRUNO } = distributionSeed;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const UUID = /^[0-9a-f-]{36}$/;

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
  await distributionSeed.insert();
});

// No worker runs here, so each test starts without the actions the one before left in the queue
beforeEach(async () => {
  await database.query("TRUNCATE contract_actions;");
  await database.query("DELETE FROM contract_distributions;");
});

async function post(body, as = orchestrator.asApprover) {
  return fetch(
    `${orchestrator.origin}/api/v1/contract-distributions`,
    await as({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

function refused(message, action) {
  return { name: "ValidationError", message, action, status_code: 400 };
}

function queued(sourceCode, person) {
  return {
    id: expect.stringMatching(UUID),
    source_code: sourceCode,
    identifier: `QD 01 LT ${String(sourceCode).padStart(2, "0")}`,
    assignee_name: person.name,
    status: "queued",
    result: null,
    error: null,
  };
}

async function storedActions() {
  const { rows } = await database.query(`
    SELECT contracts.source_code::integer, contract_actions.action, contract_actions.status_seen,
      contract_actions.assignee_code::integer, contract_actions.distribution_id
    FROM contract_actions
    JOIN contracts ON contracts.id = contract_actions.contract_id
    ORDER BY contract_actions.created_at, contracts.source_code;
  `);
  return rows;
}

describe("POST /api/v1/contract-distributions", () => {
  describe("Without the permissions", () => {
    test("Anonymous user", async () => {
      const response = await fetch(
        `${orchestrator.origin}/api/v1/contract-distributions`,
        { method: "POST" },
      );
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("create:contract_action"),
      );
    });

    test("An administrator, who does not change contracts", async () => {
      const response = await post(
        { city: "Cidade Alfa", people: [ERICA.code] },
        orchestrator.asAdministrator,
      );
      expect(response.status).toBe(403);
    });

    test("A user who may change contracts but does not see the attendants", async () => {
      const { cookie } = await orchestrator.createAuthenticatedUser({
        username: "sematendentes",
        features: authorization.features.write,
      });

      const response = await fetch(
        `${orchestrator.origin}/api/v1/contract-distributions`,
        {
          method: "POST",
          headers: { cookie, "content-type": "application/json" },
          body: JSON.stringify({ city: "Cidade Alfa", people: [ERICA.code] }),
        },
      );
      expect(response.status).toBe(403);
      expect((await response.json()).message).toBe(
        "Sua conta não vê os atendentes, então não pode distribuir os contratos.",
      );
      expect(await storedActions()).toEqual([]);
    });
  });

  describe("User who may change contracts and sees the attendants", () => {
    test("Without anyone to receive the contracts", async () => {
      for (const people of [undefined, [], ["abc"], [0], [503, 503]]) {
        const response = await post({ city: "Cidade Alfa", people });
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual(
          refused(
            "Informe em people os códigos de quem vai receber os contratos.",
            'Envie, por exemplo, { "city": "Cidade", "people": [501, 502] }.',
          ),
        );
      }
    });

    test("Without a city", async () => {
      const response = await post({ people: [ERICA.code] });
      expect(response.status).toBe(400);
      expect((await response.json()).message).toBe(
        "Escolha em city uma cidade com contratos na última leitura.",
      );
    });

    test("With someone who is not in the city's list", async () => {
      const response = await post({
        city: "Cidade Alfa",
        people: [ERICA.code, BRUNO.code],
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual(
        refused(
          "Alguém entre os escolhidos não está na lista do grupo de conferência da cidade.",
          "Abra o Distribuir de novo para ler a lista.",
        ),
      );
      expect(await storedActions()).toEqual([]);
    });

    test("With someone who is offline", async () => {
      const response = await post({
        city: "Cidade Alfa",
        people: [ERICA.code, SILVIO.code],
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual(
        refused(
          "Alguém entre os escolhidos não está online, e a distribuição só manda contrato para quem está online.",
          "Abra o Distribuir de novo para ler a lista.",
        ),
      );
      expect(await storedActions()).toEqual([]);
    });

    test("With someone the worker's settings leave out of every distribution", async () => {
      const response = await post({
        city: "Cidade Alfa",
        people: [ERICA.code, NEIDE.code],
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual(
        refused(
          "Alguém entre os escolhidos não está na lista do grupo de conferência da cidade.",
          "Abra o Distribuir de novo para ler a lista.",
        ),
      );
      expect(await storedActions()).toEqual([]);
    });

    test("With nobody who has room", async () => {
      const response = await post({
        city: "Cidade Alfa",
        people: [PAULA.code],
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual(
        refused(
          "Ninguém entre os escolhidos tem vaga: todos estão no limite de contratos em conferência.",
          "Escolha mais pessoas ou espere alguém terminar uma conferência.",
        ),
      );
      expect(await storedActions()).toEqual([]);
    });

    test("Gives the oldest first, to whoever is online with the fewest in review, never past the limit", async () => {
      const response = await post({
        city: "Cidade Alfa",
        people: [PAULA.code, RAFAEL.code, ERICA.code],
      });
      expect(response.status).toBe(201);

      // Paula is at her limit of 3. Erica starts with none and Rafael with one, and Erica stops at 2.
      const body = await response.json();
      expect(body).toEqual({
        id: expect.stringMatching(UUID),
        city: "Cidade Alfa",
        created_at: expect.stringMatching(ISO),
        status: "running",
        counts: {
          total: 4,
          queued: 4,
          running: 0,
          done: 0,
          refused: 0,
          failed: 0,
        },
        actions: [
          queued(2, ERICA),
          queued(3, RAFAEL),
          queued(1, ERICA),
          queued(4, RAFAEL),
        ],
        left: [],
        skipped: [],
      });
      expect(await storedActions()).toEqual(
        [
          [2, ERICA],
          [3, RAFAEL],
          [1, ERICA],
          [4, RAFAEL],
        ].map(([sourceCode, person]) => ({
          source_code: sourceCode,
          action: "assign",
          status_seen: "awaiting",
          assignee_code: person.code,
          distribution_id: body.id,
        })),
      );
    });

    test("Leaves awaiting what nobody has room for", async () => {
      const response = await post({
        city: "Cidade Alfa",
        people: [PAULA.code, ERICA.code],
      });
      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({
        counts: { total: 2, queued: 2 },
        actions: [queued(2, ERICA), queued(3, ERICA)],
        left: [1, 4],
        skipped: [],
      });
    });

    test("Only the contracts of the development chosen", async () => {
      const response = await post({
        city: "Cidade Alfa",
        development: "Residencial Gama",
        people: [RAFAEL.code],
      });
      expect(response.status).toBe(201);
      expect((await response.json()).actions).toEqual([queued(4, RAFAEL)]);
    });

    test("Refuses another distribution of the city while one is on its way", async () => {
      const first = await post({
        city: "Cidade Alfa",
        development: "Residencial Gama",
        people: [RAFAEL.code],
      });
      expect(first.status).toBe(201);

      const second = await post({
        city: "Cidade Alfa",
        people: [RAFAEL.code],
      });
      expect(second.status).toBe(400);
      expect(await second.json()).toEqual(
        refused(
          "Já há uma distribuição em andamento nesta cidade.",
          "Espere ela terminar.",
        ),
      );
      expect(await storedActions()).toHaveLength(1);

      // The one on its way comes with what the screen asks before proposing a split
      const preview = await fetch(
        `${orchestrator.origin}/api/v1/contract-distributions?city=Cidade+Alfa`,
        await orchestrator.asApprover(),
      );
      const { active, contracts } = await preview.json();
      expect(active).toMatchObject({
        id: (await first.json()).id,
        status: "running",
        counts: { total: 1, queued: 1 },
      });
      expect(contracts.map((item) => item.source_code)).toEqual([2, 3, 1]);
    });

    test("Leaves alone a contract already being directed", async () => {
      await orchestrator.requestContractAction(2, "assign", "awaiting", {
        assignee: PAULA.code,
      });

      const response = await post({
        city: "Cidade Alfa",
        people: [RAFAEL.code],
      });
      expect(response.status).toBe(201);
      expect((await response.json()).actions).toEqual([
        queued(3, RAFAEL),
        queued(1, RAFAEL),
        queued(4, RAFAEL),
      ]);
    });

    test("With no contract awaiting review", async () => {
      await orchestrator.requestContractAction(10, "assign", "awaiting", {
        assignee: BRUNO.code,
      });

      const response = await post({
        city: "Cidade Beta",
        people: [BRUNO.code],
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual(
        refused(
          "Não há contrato aguardando conferência para distribuir.",
          "Recarregue a página para ver os contratos como estão agora.",
        ),
      );
    });

    test("With a city whose list of attendants was never read", async () => {
      await database.query(
        "DELETE FROM source_attendants WHERE city_code = '20';",
      );

      const response = await post({
        city: "Cidade Beta",
        people: [BRUNO.code],
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual(
        refused(
          "A lista de quem pode receber os contratos desta cidade ainda não foi lida.",
          "Abra o Distribuir de novo para o Terene ler a lista.",
        ),
      );
    });
  });
});
