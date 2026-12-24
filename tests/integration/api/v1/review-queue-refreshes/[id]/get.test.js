import database from "#infra/database.js";
import orchestrator from "#tests/orchestrator.js";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

const UNKNOWN_ID = "6f1c8a52-2b0d-4c51-9a3e-0d5f1e2b7c44";
const CITIES = [
  {
    code: "10",
    name: "Cidade Alfa",
    status: "done",
    read_at: "2026-12-02T12:00:01.000Z",
    awaiting: 3,
    in_review: 2,
    left: 1,
  },
  {
    code: "20",
    name: "Cidade Beta",
    status: "reading",
    read_at: null,
    awaiting: null,
    in_review: null,
    left: null,
  },
];

async function get(id, options) {
  return fetch(
    `${orchestrator.origin}/api/v1/review-queue-refreshes/${id}`,
    options,
  );
}

async function insertRefresh() {
  const { rows } = await database.query({
    text: `
      INSERT INTO review_queue_refreshes (status, cities, created_at, started_at)
      VALUES ('running', $1, '2026-12-02T12:00:00Z', '2026-12-02T12:00:01Z')
      RETURNING id;
    `,
    values: [JSON.stringify(CITIES)],
  });
  return rows[0].id;
}

describe("GET /api/v1/review-queue-refreshes/[id]", () => {
  describe("Anonymous user", () => {
    test("Is refused without the feature", async () => {
      const response = await get(UNKNOWN_ID);

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("read:contract_refresh"),
      );
    });
  });

  describe("Default user", () => {
    test("With a refresh on its way", async () => {
      const id = await insertRefresh();
      const response = await get(id, await orchestrator.asOperator());

      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({
        id,
        status: "running",
        cities: CITIES,
        error: null,
        created_at: "2026-12-02T12:00:00.000Z",
        started_at: "2026-12-02T12:00:01.000Z",
        finished_at: null,
      });
    });

    test("Shows only the cities the account sees", async () => {
      const id = await insertRefresh();
      const { cookie } = await orchestrator.createAuthenticatedUser({
        cities: ["20"],
      });
      const response = await get(id, { headers: { cookie } });

      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.cities).toEqual([CITIES[1]]);
      expect(JSON.stringify(body)).not.toContain("Cidade Alfa");
    });

    test("With an id that does not exist, or something that is not an id", async () => {
      for (const id of [UNKNOWN_ID, "abc"]) {
        const response = await get(id, await orchestrator.asOperator());

        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({
          name: "NotFoundError",
          message: "Atualização da fila não encontrada.",
          action: "Verifique se o id da atualização está certo.",
          status_code: 404,
        });
      }
    });
  });
});
