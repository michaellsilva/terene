import database from "#infra/database.js";
import authorization from "#models/authorization.js";
import contractActionRules from "#models/contract-action-rules.js";
import orchestrator from "#tests/orchestrator.js";
import seed from "#tests/seed.js";

const OTHER_CITY = { code: "20", name: "Cidade Beta" };
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

// What a chat says is open
const PENDENCY = {
  items: [
    {
      kind: "missing",
      text: "Certidão de casamento",
      from: "automatic",
      at: "2026-12-01T14:00:00.000Z",
    },
  ],
  automatic: { at: "2026-12-01T14:00:00.000Z", clear: false },
  last_message: { from: "reviewer", at: "2026-12-01T15:00:00.000Z" },
};

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();

  const readingId = await seed.insertDoneReading();
  await seed.insertContracts(readingId, [
    [1, "Residencial Alfa", "QD 01 LT 01", "Ana", null, "awaiting", null],
    [4, "Residencial Alfa", "QD 01 LT 04", "Ana", "Bia", "approved", "signed"],
    [
      2,
      "Residencial Alfa",
      "QD 01 LT 02",
      "Ana",
      "Bia",
      "in_review",
      "missing_buyer",
      PENDENCY,
    ],
    // Approved, and its integration with the ERP undone since
    [
      5,
      "Residencial Alfa",
      "QD 01 LT 05",
      "Ana",
      "Bia",
      "approved",
      "signed",
      null,
      null,
      { since: "2026-12-01T12:00:00Z", integration: "undone" },
    ],
  ]);
  await seed.insertContracts(
    readingId,
    [[3, "Residencial Beta", "QD 02 LT 01", "Ana", "Bia", "awaiting", null]],
    { city: OTHER_CITY },
  );
  await database.query(`
    INSERT INTO source_attendants (city_code, code, name, online, read_at)
    VALUES
      ('10', 502, 'Rafael Conferente', false, '2026-12-13T12:00:00Z'),
      ('10', 501, 'Paula Conferente', true, '2026-12-13T12:00:00Z'),
      ('20', 601, 'Outra Conferente', true, '2026-12-13T12:00:00Z');
  `);
});

async function getMenu(query, as = orchestrator.asApprover) {
  return fetch(
    `${orchestrator.origin}/api/v1/contract-actions${query}`,
    await as(),
  );
}

// The items of the menu as the page builds them from what the route answers
function menuItems(menu) {
  return contractActionRules.menu({
    status: menu.status,
    signatureState: menu.signature.state,
    reviewer: menu.reviewer,
    integrationState: menu.integration?.state,
    writes: menu.writes,
  });
}

// The items that fit the contract's status. One shown only to say where it fits (greyed out whatever
// the worker may write) keeps that note
function fitting(items, status) {
  return items.filter(
    ({ id }) =>
      !contractActionRules.find(id).elsewhere?.statuses.includes(status),
  );
}

// What the window of "Distribuir" asks for, of the city of the contracts
async function getDistribution() {
  const response = await fetch(
    `${orchestrator.origin}/api/v1/contract-distributions?city=Cidade+Alfa`,
    await orchestrator.asApprover(),
  );
  expect(response.status).toBe(200);
  return response;
}

describe("GET /api/v1/contract-actions", () => {
  describe("Without the feature", () => {
    test("Anonymous user", async () => {
      const response = await fetch(
        `${orchestrator.origin}/api/v1/contract-actions?source_code=1`,
      );
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("create:contract_action"),
      );
    });

    test("A user who may search the source system", async () => {
      const response = await getMenu("?source_code=1", orchestrator.asOperator);
      expect(response.status).toBe(403);
    });
  });

  describe("User who may change contracts", () => {
    test("Without the contract's code", async () => {
      const response = await getMenu("");
      expect(response.status).toBe(400);
      expect((await response.json()).message).toBe(
        "Informe o código do contrato em source_code.",
      );
    });

    test("With a contract of a city the account does not see", async () => {
      const { cookie } = await orchestrator.createAuthenticatedUser({
        username: "menualfa",
        features: authorization.features.write,
        cities: [seed.CITY.code],
      });

      const response = await fetch(
        `${orchestrator.origin}/api/v1/contract-actions?source_code=3`,
        { headers: { cookie } },
      );
      expect(response.status).toBe(404);
    });

    test("A contract awaiting review: who may receive it, online first", async () => {
      const response = await getMenu("?source_code=1");
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({
        source_code: 1,
        status: "awaiting",
        refreshed_at: null,
        signature: { state: "unchecked", checked_at: null },
        pendency: null,
        attendants: {
          read_at: "2026-12-13T12:00:00.000Z",
          people: [
            { code: 501, name: "Paula Conferente", online: true },
            { code: 502, name: "Rafael Conferente", online: false },
          ],
        },
        reviewer: null,
        integration: null,
        writes: null,
        bot: null,
        active_action: null,
      });
    });

    test("A contract in review: its signature and its chat, who has it and who may receive it", async () => {
      const response = await getMenu("?source_code=2");
      expect(response.status).toBe(200);

      const body = await response.json();
      expect(body).toMatchObject({
        status: "in_review",
        signature: {
          state: "missing_buyer",
          checked_at: expect.stringMatching(ISO),
        },
        pendency: { items: PENDENCY.items },
        reviewer: "Bia",
        attendants: {
          people: [
            { code: 501, name: "Paula Conferente", online: true },
            { code: 502, name: "Rafael Conferente", online: false },
          ],
        },
        integration: null,
      });
    });

    test("Without the attendants, nor who has the contract, to an account that does not see them", async () => {
      const { cookie } = await orchestrator.createAuthenticatedUser({
        username: "menusemver",
        features: authorization.features.write,
      });
      const menuOf = async (code) =>
        (
          await fetch(
            `${orchestrator.origin}/api/v1/contract-actions?source_code=${code}`,
            { headers: { cookie } },
          )
        ).json();

      expect((await menuOf(1)).attendants).toBeNull();
      expect(await menuOf(2)).toMatchObject({
        status: "in_review",
        attendants: null,
        reviewer: null,
      });
    });

    test("An approved contract: where it stands with the ERP", async () => {
      // Never seen in the list of signature requests
      expect(
        (await (await getMenu("?source_code=4")).json()).integration,
      ).toEqual({ state: "unchecked", checked_at: null });
      expect(
        (await (await getMenu("?source_code=5")).json()).integration,
      ).toEqual({ state: "undone", checked_at: "2026-12-01T15:30:00.000Z" });
    });

    test("What the worker that last read the contract may write", async () => {
      await database.query(`
        INSERT INTO contract_refreshes (contract_id, status, finished_at, writes)
        SELECT id, 'done', '2026-12-13T12:00:00Z', '{approve}' FROM contracts WHERE source_code = 4;
        INSERT INTO contract_refreshes (contract_id, status, finished_at, writes)
        SELECT id, 'done', '2026-12-13T13:00:00Z', '{approve,integrate}' FROM contracts WHERE source_code = 4;
        INSERT INTO contract_refreshes (contract_id, status, finished_at)
        SELECT id, 'failed', '2026-12-13T14:00:00Z' FROM contracts WHERE source_code = 4;
      `);

      const response = await getMenu("?source_code=4");
      expect((await response.json()).writes).toEqual(["approve", "integrate"]);
    });

    test("A worker with the menu's switch off: every item closed, the ones that fit the contract with that reason, and the distribution's window untouched", async () => {
      const before = await (await getDistribution()).json();
      // Each contract last read by a worker with the calls of the profile and without the menu's mark
      await database.query(`
        INSERT INTO contract_refreshes (contract_id, status, finished_at, writes)
        SELECT id, 'done', '2026-12-13T15:00:00Z', '{approve,approveWithPending,assign,release,integrate,collectSignature,cancelSignature}'
        FROM contracts WHERE source_code IN (1, 2, 4, 5);
      `);

      const seen = [];
      for (const code of [1, 2, 4, 5]) {
        const menu = await (await getMenu(`?source_code=${code}`)).json();
        expect(menu.writes).not.toContain("menu");

        const items = menuItems(menu);
        expect(items.filter(({ allowed }) => allowed)).toEqual([]);

        for (const item of fitting(items, menu.status)) {
          expect(item).toMatchObject({
            allowed: false,
            note: "As ações do menu estão desligadas no worker",
            confirm: null,
          });
          seen.push(item.id);
        }
      }
      // Every action of the menu was among them
      expect([...new Set(seen)].sort()).toEqual(
        contractActionRules.actions.map(({ id }) => id).sort(),
      );

      // The same contracts read by a worker with the switch on: the menu opens again
      await database.query(`
        INSERT INTO contract_refreshes (contract_id, status, finished_at, writes)
        SELECT id, 'done', '2026-12-13T16:00:00Z', '{approve,approveWithPending,assign,release,integrate,collectSignature,cancelSignature,menu}'
        FROM contracts WHERE source_code IN (1, 2, 4, 5);
      `);
      for (const code of [1, 2, 4, 5]) {
        const menu = await (await getMenu(`?source_code=${code}`)).json();
        const items = menuItems(menu);

        expect(items.some(({ allowed }) => allowed)).toBe(true);
        expect(
          items.filter(({ note }) => /desligad|perfil/.test(note)),
        ).toEqual([]);
      }

      // The window of "Distribuir" answers the same, whatever the mark
      expect(await (await getDistribution()).json()).toEqual(before);
    });

    test("The review bot's opinion of a contract on its way, to whoever sees the bot", async () => {
      const { cookie } = await orchestrator.createAuthenticatedUser({
        username: "menubot",
        features: [
          ...authorization.features.write,
          ...authorization.features.privileged,
        ],
      });
      const asBotViewer = { headers: { cookie } };
      const menuOf = async (code) =>
        (
          await fetch(
            `${orchestrator.origin}/api/v1/contract-actions?source_code=${code}`,
            asBotViewer,
          )
        ).json();

      // The chat and the signature just read, as the menu leaves them when it opens
      await database.query(`
        UPDATE contract_signatures SET checked_at = now()
        WHERE contract_id = (SELECT id FROM contracts WHERE source_code = 2);
        UPDATE contract_pendencies SET read_at = now()
        WHERE contract_id = (SELECT id FROM contracts WHERE source_code = 2);
      `);

      // Never audited nor sent to the bot: the opinion from what the app keeps
      expect((await menuOf(2)).bot).toEqual({
        opinion: {
          verdict: expect.any(String),
          reasons: expect.arrayContaining([
            { kind: "unaudited" },
            { kind: "signature", state: "missing_buyer" },
          ]),
          audited_at: null,
        },
        check: null,
      });

      // The latest time it was sent to the bot
      await database.query(`
        INSERT INTO bot_reviews (contract_id, status, created_at, finished_at)
        SELECT id, 'done', '2026-12-13T12:00:00Z', '2026-12-13T12:01:00Z'
        FROM contracts WHERE source_code = 2;
        INSERT INTO bot_reviews (contract_id, status, created_at)
        SELECT id, 'running', '2026-12-13T13:00:00Z'
        FROM contracts WHERE source_code = 2;
      `);
      expect((await menuOf(2)).bot.check).toEqual({
        id: expect.any(String),
        status: "running",
        error: null,
        created_at: "2026-12-13T13:00:00.000Z",
        finished_at: null,
      });

      // An approved contract has no opinion
      expect((await menuOf(4)).bot).toBeNull();

      // Nor does it go to whoever does not see the bot
      const response = await getMenu("?source_code=2");
      expect((await response.json()).bot).toBeNull();
    });

    test("With the action on its way on the contract", async () => {
      const posted = await fetch(
        `${orchestrator.origin}/api/v1/contract-actions`,
        await orchestrator.asApprover({
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            source_code: 1,
            action: "approve_with_pending",
            status_seen: "awaiting",
          }),
        }),
      );
      expect(posted.status).toBe(201);
      const action = await posted.json();

      const response = await getMenu("?source_code=1");
      expect((await response.json()).active_action).toEqual(action);
    });
  });
});
