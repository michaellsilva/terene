import database from "#infra/database.js";
import authorization from "#models/authorization.js";
import orchestrator from "#tests/orchestrator.js";
import seed from "#tests/seed.js";

const BETA = { code: "20", name: "Cidade Beta" };
const GAMA = { code: "30", name: "Cidade Gama" };

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

beforeEach(async () => {
  await database.query("DELETE FROM review_queue_refreshes;");
});

async function post(body, options) {
  const { headers, ...rest } = options ?? (await orchestrator.asOperator());

  return fetch(`${orchestrator.origin}/api/v1/review-queue-refreshes`, {
    ...rest,
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

async function searcherOf(cities) {
  const { cookie } = await orchestrator.createAuthenticatedUser({
    features: authorization.features.search,
    cities,
  });
  return { headers: { cookie } };
}

async function askedCities() {
  const { rows } = await database.query(
    "SELECT city_codes FROM review_queue_refreshes ORDER BY created_at;",
  );
  return rows.map((row) => row.city_codes);
}

// What a refused request answers, once it is sure that nothing was queued
async function refusalOf(response) {
  expect(response.status).toBe(400);
  expect(await askedCities()).toEqual([]);
  return response.json();
}

function validationError(message, action) {
  return { name: "ValidationError", message, action, status_code: 400 };
}

describe("POST /api/v1/review-queue-refreshes", () => {
  describe("Anonymous user", () => {
    test("Is refused without the feature", async () => {
      const response = await fetch(
        `${orchestrator.origin}/api/v1/review-queue-refreshes`,
        { method: "POST" },
      );
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("create:contract_refresh"),
      );
    });
  });

  describe("User who may not search", () => {
    test("Is refused", async () => {
      const { cookie } = await orchestrator.createAuthenticatedUser();
      const response = await post({}, { headers: { cookie } });

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("create:contract_refresh"),
      );
    });
  });

  describe("User who may search", () => {
    test("Before the first reading", async () => {
      expect(await refusalOf(await post({}))).toEqual(
        validationError(
          "Ainda não há leitura concluída.",
          "Clique em Ler agora para fazer a primeira. Depois dela dá para atualizar só a fila.",
        ),
      );
    });

    describe("With the cities of a reading", () => {
      beforeAll(async () => {
        await seed.insertDoneReading({
          at: "2026-12-01T16:00:00Z",
          cities: [seed.CITY, BETA, GAMA],
        });
      });

      test("Queues a refresh of every city for the worker", async () => {
        const response = await post({});
        expect(response.status).toBe(201);

        const body = await response.json();

        expect(body).toEqual({
          id: expect.stringMatching(/^[0-9a-f-]{36}$/),
          status: "queued",
          cities: null,
          error: null,
          created_at: expect.any(String),
          started_at: null,
          finished_at: null,
        });
        expect(await askedCities()).toEqual([null]);

        const jobs = await database.query({
          text: "SELECT count(*)::integer AS count FROM pgboss.job WHERE name = 'review-queue-refreshes' AND data->>'refreshId' = $1;",
          values: [body.id],
        });
        expect(jobs.rows[0].count).toBe(1);
      });

      test("Queues only the cities chosen", async () => {
        const one = await post({ cities: ["Cidade Beta"] });
        const two = await post({
          cities: ["Cidade Gama", "Cidade Alfa", "Cidade Gama"],
        });

        expect(one.status).toBe(201);
        expect(two.status).toBe(201);
        expect(await askedCities()).toEqual([["20"], ["30", "10"]]);
      });

      test("For a distribution, only from whoever may ask for one", async () => {
        const body = { cities: ["Cidade Beta"], for_distribution: true };

        const refused = await post(body);
        expect(refused.status).toBe(403);
        expect(await refused.json()).toEqual(
          orchestrator.forbidden("create:contract_action"),
        );
        expect(await askedCities()).toEqual([]);

        const taken = await post(body, await orchestrator.asDistributor());
        expect(taken.status).toBe(201);
        expect(await askedCities()).toEqual([["20"]]);
      });

      test("For a distribution, gives the one made for another a moment ago, and never one that read less", async () => {
        const body = { cities: ["Cidade Beta"], for_distribution: true };
        const distributor = await orchestrator.asDistributor();
        const finish = (id, ago) =>
          database.query({
            text: `
              UPDATE review_queue_refreshes
              SET status = 'done', started_at = now() - interval '2 hours', finished_at = now() - $2::interval
              WHERE id = $1;`,
            values: [id, ago],
          });

        // The queue alone does not say who may receive the contracts, on its way or done
        const queue = await (await post({ cities: ["Cidade Beta"] })).json();
        const first = await post(body, distributor);
        expect(first.status).toBe(201);
        const { id } = await first.json();
        expect(id).not.toBe(queue.id);
        await finish(queue.id, "10 seconds");

        // On its way, then done a moment ago, for this city but not for others
        const meanwhile = await post(body, distributor);
        expect(meanwhile.status).toBe(200);
        expect((await meanwhile.json()).id).toBe(id);
        await finish(id, "90 seconds");
        const after = await post(body, distributor);
        expect(after.status).toBe(200);
        expect(await after.json()).toMatchObject({ id, status: "done" });
        const wider = await post({ for_distribution: true }, distributor);
        expect(wider.status).toBe(201);
        await finish((await wider.json()).id, "1 hour");

        // Too long ago
        await finish(id, "3 minutes");
        expect((await post(body, distributor)).status).toBe(201);
      });

      test("Queues only the cities the account sees", async () => {
        const response = await post({}, await searcherOf(["20", "30"]));

        expect(response.status).toBe(201);
        expect(await askedCities()).toEqual([["20", "30"]]);
      });

      test("Gives the refresh on its way when it covers the same cities, and a new one when it does not", async () => {
        const beta = await (await post({ cities: ["Cidade Beta"] })).json();

        const again = await post({ cities: ["Cidade Beta"] });
        expect(again.status).toBe(200);
        expect((await again.json()).id).toBe(beta.id);

        const every = await post({});
        expect(every.status).toBe(201);
        const everyId = (await every.json()).id;

        // Every city includes this one
        const gama = await post({ cities: ["Cidade Gama"] });
        expect(gama.status).toBe(200);
        expect((await gama.json()).id).toBe(everyId);
        expect(await askedCities()).toEqual([["20"], null]);
      });

      test("With a city the reading does not have, or the account does not see", async () => {
        const unknown = validationError(
          "Escolha em cities só cidades da última leitura.",
          "Sem cities, a atualização é de todas as cidades da conta.",
        );
        const delta = await post({ cities: ["Cidade Beta", "Cidade Delta"] });
        const hidden = await post(
          { cities: ["Cidade Alfa"] },
          await searcherOf(["20"]),
        );

        expect(await refusalOf(delta)).toEqual(unknown);
        expect(await refusalOf(hidden)).toEqual(unknown);

        for (const cities of [[], "Cidade Beta", [["Cidade Beta"]]]) {
          expect(await refusalOf(await post({ cities }))).toEqual(unknown);
        }
      });

      test("With an account that sees no city", async () => {
        const response = await post({}, await searcherOf([]));

        expect(await refusalOf(response)).toEqual(
          validationError(
            "Sua conta ainda não vê nenhuma cidade.",
            "Peça a um administrador as cidades que você confere.",
          ),
        );
      });

      test("While a whole reading is on its way", async () => {
        const { rows } = await database.query(
          "INSERT INTO readings (status) VALUES ('running') RETURNING id;",
        );

        expect(await refusalOf(await post({}))).toEqual(
          validationError(
            "Há uma leitura de todos os contratos em andamento.",
            "Espere ela terminar: ela traz a fila também.",
          ),
        );
        await database.query({
          text: "DELETE FROM readings WHERE id = $1;",
          values: [rows[0].id],
        });
      });
    });
  });
});
