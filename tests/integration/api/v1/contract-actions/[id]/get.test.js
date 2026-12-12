import authorization from "#models/authorization.js";
import orchestrator from "#tests/orchestrator.js";
import seed from "#tests/seed.js";

const OTHER_CITY = { code: "20", name: "Cidade Beta" };

let otherCityAction;

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();

  const readingId = await seed.insertDoneReading();
  await seed.insertContracts(
    readingId,
    [
      [
        6,
        "Residencial Beta",
        "QD 02 LT 01",
        "Ana",
        "Bia",
        "approved",
        "not_sent",
      ],
    ],
    { city: OTHER_CITY },
  );
  otherCityAction = await orchestrator.requestContractAction(
    6,
    "collect_signature",
    "approved",
  );
});

async function get(id, as = orchestrator.asApprover) {
  return fetch(
    `${orchestrator.origin}/api/v1/contract-actions/${id}`,
    await as(),
  );
}

describe("GET /api/v1/contract-actions/[id]", () => {
  test("Anonymous user", async () => {
    const response = await fetch(
      `${orchestrator.origin}/api/v1/contract-actions/${otherCityAction.id}`,
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual(
      orchestrator.forbidden("create:contract_action"),
    );
  });

  test("A user who may search but not change contracts", async () => {
    const response = await get(otherCityAction.id, orchestrator.asOperator);
    expect(response.status).toBe(403);
  });

  test("The action, as it stands", async () => {
    const response = await get(otherCityAction.id);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual(otherCityAction);
  });

  test("An id that is not one", async () => {
    const response = await get("nao-e-um-id");
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      name: "NotFoundError",
      message: "Ação de contrato não encontrada.",
      action: "Verifique se o id da ação está certo.",
      status_code: 404,
    });
  });

  test("An action on a contract of a city the account does not see", async () => {
    const { cookie } = await orchestrator.createAuthenticatedUser({
      username: "aprovaalfa",
      features: authorization.features.write,
      cities: [seed.CITY.code],
    });

    const response = await fetch(
      `${orchestrator.origin}/api/v1/contract-actions/${otherCityAction.id}`,
      { headers: { cookie } },
    );
    expect(response.status).toBe(404);
  });
});
