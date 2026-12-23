import database from "#infra/database.js";
import authorization from "#models/authorization.js";
import distributionSeed from "#tests/distribution-seed.js";
import orchestrator from "#tests/orchestrator.js";
import seed from "#tests/seed.js";

const { BRUNO } = distributionSeed;

let distribution;

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
  await distributionSeed.insert();
  distribution = await orchestrator.requestDistribution(
    ["Cidade Beta"],
    [BRUNO.code],
  );
});

async function get(id, as = orchestrator.asApprover) {
  return fetch(
    `${orchestrator.origin}/api/v1/contract-distributions/${id}`,
    await as(),
  );
}

const NOT_FOUND = {
  name: "NotFoundError",
  message: "Distribuição não encontrada.",
  action: "Verifique se o id da distribuição está certo.",
  status_code: 404,
};

describe("GET /api/v1/contract-distributions/[id]", () => {
  test("Anonymous user", async () => {
    const response = await fetch(
      `${orchestrator.origin}/api/v1/contract-distributions/${distribution.id}`,
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual(
      orchestrator.forbidden("create:contract_action"),
    );
  });

  test("A user who may search but not change contracts", async () => {
    const response = await get(distribution.id, orchestrator.asOperator);
    expect(response.status).toBe(403);
  });

  test("A user who may change contracts but does not see the attendants", async () => {
    const { cookie } = await orchestrator.createAuthenticatedUser({
      username: "sematendentes",
      features: authorization.features.write,
    });

    const response = await fetch(
      `${orchestrator.origin}/api/v1/contract-distributions/${distribution.id}`,
      { headers: { cookie } },
    );
    expect(response.status).toBe(403);
  });

  test("The distribution, with each contract and who it goes to", async () => {
    const response = await get(distribution.id);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");

    const { left, skipped, ...asked } = distribution;
    expect(left).toEqual([]);
    expect(skipped).toEqual([]);
    expect(await response.json()).toEqual(asked);
    expect(asked).toMatchObject({
      cities: ["Cidade Beta"],
      status: "running",
      counts: { total: 1, queued: 1 },
      actions: [
        {
          source_code: 10,
          city: "Cidade Beta",
          identifier: "QD 01 LT 10",
          assignee_name: BRUNO.name,
          status: "queued",
          returned: false,
        },
      ],
    });
  });

  test("An id that is not one", async () => {
    const response = await get("nao-e-um-id");
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual(NOT_FOUND);
  });

  test("An id no distribution has", async () => {
    const response = await get("00000000-0000-4000-8000-000000000000");
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual(NOT_FOUND);
  });

  test("A distribution of a city the account does not see", async () => {
    const { cookie } = await orchestrator.createAuthenticatedUser({
      username: "distribuialfa",
      features: [
        ...authorization.features.write,
        ...authorization.features.reviewer,
      ],
      cities: [seed.CITY.code],
    });

    const response = await fetch(
      `${orchestrator.origin}/api/v1/contract-distributions/${distribution.id}`,
      { headers: { cookie } },
    );
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual(NOT_FOUND);
  });

  test("Of a distribution of two cities, only the contracts of the one the account sees", async () => {
    const both = await orchestrator.requestDistribution(
      ["Cidade Alfa", "Cidade Gama"],
      [distributionSeed.ERICA.code, distributionSeed.CARLA.code],
    );
    expect(both.cities).toEqual(["Cidade Alfa", "Cidade Gama"]);
    expect(both.actions.map((action) => action.city).sort()).toEqual([
      "Cidade Alfa",
      "Cidade Alfa",
      "Cidade Gama",
    ]);

    const { cookie } = await orchestrator.createAuthenticatedUser({
      username: "distribuigama",
      features: [
        ...authorization.features.write,
        ...authorization.features.reviewer,
      ],
      cities: [distributionSeed.THIRD_CITY.code],
    });
    const response = await fetch(
      `${orchestrator.origin}/api/v1/contract-distributions/${both.id}`,
      { headers: { cookie } },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      cities: ["Cidade Gama"],
      counts: { total: 1, queued: 1 },
      actions: [{ source_code: 20, city: "Cidade Gama" }],
    });
  });

  test("Says which contracts were given and are awaiting review again", async () => {
    await database.query({
      text: "UPDATE contract_actions SET status = 'done', result = 'assigned' WHERE distribution_id = $1;",
      values: [distribution.id],
    });

    // The contract is still awaiting: it came back, or never left
    const back = await (await get(distribution.id)).json();
    expect(back.status).toBe("done");
    expect(back.actions).toEqual([
      expect.objectContaining({
        source_code: 10,
        status: "done",
        returned: true,
      }),
    ]);

    await database.query(
      "UPDATE contracts SET status = 'in_review' WHERE source_code = 10;",
    );
    const kept = await (await get(distribution.id)).json();
    expect(kept.actions[0].returned).toBe(false);
  });
});
