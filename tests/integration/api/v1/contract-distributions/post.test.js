import database from "#infra/database.js";
import authorization from "#models/authorization.js";
import distributionSeed from "#tests/distribution-seed.js";
import orchestrator from "#tests/orchestrator.js";

const { PAULA, RAFAEL, ERICA, SILVIO, NEIDE, BRUNO, CARLA } = distributionSeed;
const EXAMPLE =
  'Envie, por exemplo, { "cities": ["Cidade"], "people": [501, 502] }.';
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
  await database.query("TRUNCATE attendants_not_reviewing;");
  await database.query(
    "UPDATE contracts SET returned_from = NULL, returned_from_code = NULL;",
  );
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

function queued(sourceCode, person, city = "Cidade Alfa") {
  return {
    id: expect.stringMatching(UUID),
    source_code: sourceCode,
    city,
    identifier: `QD 01 LT ${String(sourceCode).padStart(2, "0")}`,
    assignee_name: person.name,
    status: "queued",
    result: null,
    error: null,
    returned: false,
  };
}

function left(sourceCode, reason) {
  return { source_code: sourceCode, reason };
}

// As the source had them when they came back to the queue
async function giveBack(sourceCode, person) {
  await database.query({
    text: "UPDATE contracts SET returned_from = $2, returned_from_code = $3 WHERE source_code = $1;",
    values: [sourceCode, person.name, person.code],
  });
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
        { cities: ["Cidade Alfa"], people: [ERICA.code] },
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
          body: JSON.stringify({
            cities: ["Cidade Alfa"],
            people: [ERICA.code],
          }),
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
        const response = await post({ cities: ["Cidade Alfa"], people });
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual(
          refused(
            "Informe em people os códigos de quem vai receber os contratos.",
            EXAMPLE,
          ),
        );
      }
    });

    test("Without the cities: never every one because they were forgotten", async () => {
      for (const cities of [undefined, [], "Cidade Alfa"]) {
        const response = await post({ cities, people: [ERICA.code] });
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual(
          refused("Informe em cities as cidades da distribuição.", EXAMPLE),
        );
      }
      expect(await storedActions()).toEqual([]);
    });

    test("With a city that has no contracts in the reading", async () => {
      const response = await post({
        cities: ["Cidade Alfa", "Cidade Zeta"],
        people: [ERICA.code],
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual(
        refused(
          "Escolha em cities só cidades com contratos na última leitura.",
          EXAMPLE,
        ),
      );
    });

    test("With someone who is not in the city's list", async () => {
      const response = await post({
        cities: ["Cidade Alfa"],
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
        cities: ["Cidade Alfa"],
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

    test("With someone an administrator marked as not reviewing, online or not", async () => {
      await database.query({
        text: "INSERT INTO attendants_not_reviewing (code, name) VALUES ($1, $2);",
        values: [RAFAEL.code, RAFAEL.name],
      });

      const response = await post({
        cities: ["Cidade Alfa"],
        people: [ERICA.code, RAFAEL.code],
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual(
        refused(
          "Alguém entre os escolhidos foi marcado como quem não está conferindo.",
          "Abra o Distribuir de novo para ler a lista.",
        ),
      );
      expect(await storedActions()).toEqual([]);
    });

    test("With someone the worker's settings leave out of every distribution", async () => {
      const response = await post({
        cities: ["Cidade Alfa"],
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
        cities: ["Cidade Alfa"],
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
        cities: ["Cidade Alfa"],
        people: [PAULA.code, RAFAEL.code, ERICA.code],
      });
      expect(response.status).toBe(201);

      // Paula is at her limit of 3. Erica starts with none and Rafael with one, and Erica stops at 2.
      const body = await response.json();
      expect(body).toEqual({
        id: expect.stringMatching(UUID),
        cities: ["Cidade Alfa"],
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
        cities: ["Cidade Alfa"],
        people: [PAULA.code, ERICA.code],
      });
      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({
        counts: { total: 2, queued: 2 },
        actions: [queued(2, ERICA), queued(3, ERICA)],
        left: [left(1, "no_room"), left(4, "no_room")],
        skipped: [],
      });
    });

    test("Several cities at once: the oldest first whatever the city, only to who receives from it, with one limit for all", async () => {
      const response = await post({
        cities: ["Cidade Gama", "Cidade Alfa", "Cidade Beta"],
        people: [ERICA.code, CARLA.code, BRUNO.code],
      });
      expect(response.status).toBe(201);

      const body = await response.json();
      expect(body).toMatchObject({
        cities: ["Cidade Alfa", "Cidade Beta", "Cidade Gama"],
        counts: { total: 4, queued: 4 },
        // Erica is of Cidade Alfa and Cidade Gama, and has room for two in all
        actions: [
          queued(2, ERICA),
          queued(10, BRUNO, "Cidade Beta"),
          queued(20, CARLA, "Cidade Gama"),
          queued(3, ERICA),
        ],
        left: [left(1, "no_room"), left(4, "no_room")],
      });
    });

    test("A city left out keeps its contracts, and its people cannot be chosen", async () => {
      const response = await post({
        cities: ["Cidade Beta", "Cidade Gama"],
        people: [ERICA.code, BRUNO.code],
      });
      expect(response.status).toBe(201);
      expect((await response.json()).actions).toEqual([
        queued(10, BRUNO, "Cidade Beta"),
        queued(20, ERICA, "Cidade Gama"),
      ]);

      await database.query("TRUNCATE contract_actions;");
      const wrong = await post({
        cities: ["Cidade Beta", "Cidade Gama"],
        people: [RAFAEL.code],
      });
      expect(wrong.status).toBe(400);
      expect((await wrong.json()).message).toBe(
        "Alguém entre os escolhidos não está na lista do grupo de conferência destas cidades.",
      );
    });

    test("Leaves awaiting the contracts of a city nobody chosen receives from", async () => {
      const response = await post({
        cities: ["Cidade Alfa", "Cidade Beta"],
        people: [ERICA.code],
      });
      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({
        actions: [queued(2, ERICA), queued(3, ERICA)],
        left: [left(10, "nobody"), left(1, "no_room"), left(4, "no_room")],
      });
    });

    test("Never gives a contract back to who already had it, and says so when nobody else has room", async () => {
      await giveBack(2, ERICA);
      await giveBack(4, RAFAEL);

      // Erica has the fewest, and the oldest contract came back from her
      const response = await post({
        cities: ["Cidade Alfa"],
        people: [ERICA.code, RAFAEL.code],
      });
      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({
        actions: [queued(2, RAFAEL), queued(3, ERICA), queued(1, ERICA)],
        left: [left(4, "returned")],
      });

      await database.query("TRUNCATE contract_actions;");
      const alone = await post({
        cities: ["Cidade Alfa"],
        development: "Residencial Gama",
        people: [RAFAEL.code],
      });
      expect(alone.status).toBe(400);
      expect(await alone.json()).toEqual(
        refused(
          "Entre os escolhidos, só tem vaga quem já esteve com estes contratos, e um contrato não volta sozinho para a mesma pessoa.",
          "Escolha mais pessoas, ou direcione o contrato pelo menu dele.",
        ),
      );
    });

    test("Another account with the same name is someone else", async () => {
      await giveBack(4, { code: 509, name: RAFAEL.name });

      const response = await post({
        cities: ["Cidade Alfa"],
        development: "Residencial Gama",
        people: [RAFAEL.code],
      });
      expect(response.status).toBe(201);
      expect((await response.json()).actions).toEqual([queued(4, RAFAEL)]);
    });

    test("Only the contracts of the development chosen", async () => {
      const response = await post({
        cities: ["Cidade Alfa"],
        development: "Residencial Gama",
        people: [RAFAEL.code],
      });
      expect(response.status).toBe(201);
      expect((await response.json()).actions).toEqual([queued(4, RAFAEL)]);
    });

    test("Refuses another distribution of the city while one is on its way", async () => {
      const first = await post({
        cities: ["Cidade Alfa"],
        development: "Residencial Gama",
        people: [RAFAEL.code],
      });
      expect(first.status).toBe(201);

      const second = await post({
        cities: ["Cidade Alfa"],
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

      // Nor one that takes in the city together with others; another city is free
      const wider = await post({
        cities: ["Cidade Alfa", "Cidade Beta"],
        people: [BRUNO.code],
      });
      expect(wider.status).toBe(400);
      expect((await wider.json()).message).toBe(
        "Já há uma distribuição em andamento numa destas cidades.",
      );
      const other = await post({
        cities: ["Cidade Beta"],
        people: [BRUNO.code],
      });
      expect(other.status).toBe(201);
    });

    test("Leaves alone a contract already being directed", async () => {
      await orchestrator.requestContractAction(2, "assign", "awaiting", {
        assignee: PAULA.code,
      });

      const response = await post({
        cities: ["Cidade Alfa"],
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
        cities: ["Cidade Beta"],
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
        cities: ["Cidade Beta"],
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
