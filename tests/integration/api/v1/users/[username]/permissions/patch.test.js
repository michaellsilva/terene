import authorization from "#models/authorization.js";
import orchestrator from "#tests/orchestrator.js";
import seed from "#tests/seed.js";

const BETA = { code: "20", name: "Cidade Beta" };

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();

  const readingId = await seed.insertDoneReading({
    cities: [seed.CITY, BETA],
  });
  await seed.insertContracts(readingId, [
    [1, "Residencial Alfa", "QD 1 LT 1", null, null, "pending"],
  ]);
  await seed.insertContracts(
    readingId,
    [[2, "Jardim Delta", "QD 2 LT 1", null, null, "pending"]],
    { city: BETA },
  );
});

async function patch(username, body, as = orchestrator.asAdministrator) {
  return fetch(
    `${orchestrator.origin}/api/v1/users/${username}/permissions`,
    await as({
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

// What the account sees and may do on its next request
async function citiesSeenWith(cookie) {
  const response = await fetch(
    `${orchestrator.origin}/api/v1/contracts?status=pending`,
    { headers: { cookie } },
  );
  expect(response.status).toBe(200);
  return (await response.json()).cities.map((city) => city.name);
}

// Whether the account gets the attendant of each contract
async function seesReviewersWith(cookie) {
  const response = await fetch(
    `${orchestrator.origin}/api/v1/contracts?status=pending`,
    { headers: { cookie } },
  );
  expect(response.status).toBe(200);

  const { contracts } = await response.json();
  expect(contracts.length).toBeGreaterThan(0);

  return contracts.every((item) => "reviewer" in item);
}

async function requestReadingWith(cookie) {
  const response = await fetch(`${orchestrator.origin}/api/v1/readings`, {
    method: "POST",
    headers: { cookie },
  });
  return response.status;
}

function validationError(message, action) {
  return { name: "ValidationError", message, action, status_code: 400 };
}

const withSearch = [
  ...authorization.features.activated,
  ...authorization.features.search,
].toSorted();

describe("PATCH /api/v1/users/[username]/permissions", () => {
  describe("Anonymous user", () => {
    test("Is refused", async () => {
      const response = await patch(
        "operador",
        { cities: null },
        async (options) => options,
      );
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("update:user:permissions"),
      );
    });
  });

  describe("Default user", () => {
    test("Is refused, even for their own account", async () => {
      const response = await patch(
        "operador",
        { cities: null },
        orchestrator.asOperator,
      );
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("update:user:permissions"),
      );
    });
  });

  describe("Admin user", () => {
    describe("Changing an account that starts with nothing", () => {
      let account;

      beforeAll(async () => {
        account = await orchestrator.createAuthenticatedUser({
          username: "conferente",
          cities: [],
        });
      });

      test("Gives it some cities and the search, which count from its next request", async () => {
        expect(await citiesSeenWith(account.cookie)).toEqual([]);
        expect(await requestReadingWith(account.cookie)).toBe(403);

        const response = await patch("conferente", {
          cities: ["20", "10", "20"],
          search: true,
        });
        expect(response.status).toBe(200);

        const responseBody = await response.json();

        expect(responseBody).toEqual({
          id: account.user.id,
          username: "conferente",
          email: "conferente@example.com",
          features: withSearch,
          cities: ["10", "20"],
          created_at: account.user.created_at.toISOString(),
          updated_at: expect.any(String),
        });
        expect(await citiesSeenWith(account.cookie)).toEqual([
          "Cidade Alfa",
          "Cidade Beta",
        ]);
        expect(await requestReadingWith(account.cookie)).toBe(201);
      });

      test("Takes the search away and leaves it one city", async () => {
        const response = await patch("conferente", {
          cities: ["20"],
          search: false,
        });
        expect(response.status).toBe(200);

        const responseBody = await response.json();

        expect(responseBody.features).toEqual(
          authorization.features.activated.toSorted(),
        );
        expect(responseBody.cities).toEqual(["20"]);
        expect(await citiesSeenWith(account.cookie)).toEqual(["Cidade Beta"]);
        expect(await requestReadingWith(account.cookie)).toBe(403);
      });

      test("Changes only what it gets", async () => {
        const searchOnly = await patch("conferente", { search: true });
        expect(searchOnly.status).toBe(200);
        expect(await searchOnly.json()).toMatchObject({
          features: withSearch,
          cities: ["20"],
        });

        const citiesOnly = await patch("conferente", { cities: null });
        expect(citiesOnly.status).toBe(200);
        expect(await citiesOnly.json()).toMatchObject({
          features: withSearch,
          cities: null,
        });
        expect(await citiesSeenWith(account.cookie)).toEqual([
          "Cidade Alfa",
          "Cidade Beta",
        ]);
      });

      test("Takes the codes as numbers too", async () => {
        const response = await patch("conferente", { cities: [10] });
        expect(response.status).toBe(200);
        expect((await response.json()).cities).toEqual(["10"]);
      });

      test("Lets it see the attendants from its next request, and takes them away", async () => {
        expect(await seesReviewersWith(account.cookie)).toBe(false);

        const given = await patch("conferente", { reviewers: true });
        expect(given.status).toBe(200);
        expect(await given.json()).toMatchObject({
          features: [
            ...withSearch,
            ...authorization.features.reviewer,
          ].toSorted(),
          cities: ["10"],
        });
        expect(await seesReviewersWith(account.cookie)).toBe(true);

        const taken = await patch("conferente", {
          search: false,
          reviewers: false,
        });
        expect(taken.status).toBe(200);
        expect((await taken.json()).features).toEqual(
          authorization.features.activated.toSorted(),
        );
        expect(await seesReviewersWith(account.cookie)).toBe(false);
      });
    });

    describe("Sending something wrong", () => {
      test("With nothing to change", async () => {
        const response = await patch("operador", { username: "outro" });
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual(
          validationError(
            "Nada para atualizar.",
            "Envie cities, search, reviewers ou mais de um.",
          ),
        );
      });

      test.each([["10"], [[""]], [["10 20"]], [[1.5]], [{ code: "10" }]])(
        "With the cities as %j",
        async (cities) => {
          const response = await patch("operador", { cities });
          expect(response.status).toBe(400);
          expect(await response.json()).toEqual(
            validationError(
              "Informe as cidades como uma lista de códigos, ou null para todas.",
              'Envie, por exemplo, { "cities": ["10", "20"] }.',
            ),
          );
        },
      );

      test("With the search as a word", async () => {
        const response = await patch("operador", { search: "sim" });
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual(
          validationError(
            "Informe search como true ou false.",
            "true deixa a conta pedir leituras ao sistema de origem; false tira essa permissão.",
          ),
        );
      });

      test("With the attendants as a word", async () => {
        const response = await patch("operador", { reviewers: "sim" });
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual(
          validationError(
            "Informe reviewers como true ou false.",
            "true deixa a conta ver o atendente de cada contrato; false tira essa permissão.",
          ),
        );
      });

      test("Taking the attendants away from an administrator", async () => {
        const response = await patch("administrador", { reviewers: false });
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual(
          validationError(
            "Um administrador sempre vê os atendentes.",
            "Para tirar essa permissão, tire antes as de administrador da conta com npm run users:grant -- <usuario> --revoke.",
          ),
        );
      });

      test("With an account that does not exist", async () => {
        const response = await patch("ninguem", { cities: null });
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({
          name: "NotFoundError",
          message: "O nome de usuário informado não foi encontrado.",
          action: "Confira se o nome de usuário está certo.",
          status_code: 404,
        });
      });
    });
  });
});
