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
  distribution = await orchestrator.requestDistribution("Cidade Beta", [
    BRUNO.code,
  ]);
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
      city: "Cidade Beta",
      status: "running",
      counts: { total: 1, queued: 1 },
      actions: [
        {
          source_code: 10,
          identifier: "QD 01 LT 10",
          assignee_name: BRUNO.name,
          status: "queued",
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
});
