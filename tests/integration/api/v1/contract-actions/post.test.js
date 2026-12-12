import database from "#infra/database.js";
import authorization from "#models/authorization.js";
import orchestrator from "#tests/orchestrator.js";
import seed from "#tests/seed.js";

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const OTHER_CITY = { code: "20", name: "Cidade Beta" };

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();

  const readingId = await seed.insertDoneReading();
  await seed.insertContracts(readingId, [
    [
      1,
      "Residencial Alfa",
      "QD 01 LT 01",
      "Ana",
      "Bia",
      "approved",
      "not_sent",
    ],
    [
      2,
      "Residencial Alfa",
      "QD 01 LT 02",
      "Ana",
      "Bia",
      "approved",
      "missing_buyer",
    ],
    [
      3,
      "Residencial Alfa",
      "QD 01 LT 03",
      "Ana",
      "Bia",
      "approved_with_pending",
      "missing_both",
    ],
    [4, "Residencial Alfa", "QD 01 LT 04", "Ana", "Bia", "pending", "not_sent"],
    [
      5,
      "Residencial Alfa",
      "QD 01 LT 05",
      "Ana",
      "Bia",
      "approved_with_pending",
      "not_sent",
    ],
  ]);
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
});

async function post(body, as = orchestrator.asApprover) {
  return fetch(
    `${orchestrator.origin}/api/v1/contract-actions`,
    await as({
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

function refused(message) {
  return {
    name: "ValidationError",
    message,
    action: "Recarregue a página para ver o contrato como está agora.",
    status_code: 400,
  };
}

describe("POST /api/v1/contract-actions", () => {
  describe("Without the feature", () => {
    test("Anonymous user", async () => {
      const response = await fetch(
        `${orchestrator.origin}/api/v1/contract-actions`,
        { method: "POST" },
      );
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("create:contract_action"),
      );
    });

    test("A user who may search the source system", async () => {
      const response = await post(
        {
          source_code: 1,
          action: "collect_signature",
          status_seen: "approved",
        },
        orchestrator.asOperator,
      );
      expect(response.status).toBe(403);
    });

    test("An administrator, who does not get it with the others", async () => {
      expect(authorization.features.privileged).not.toContain(
        "create:contract_action",
      );

      const response = await post(
        {
          source_code: 1,
          action: "collect_signature",
          status_seen: "approved",
        },
        orchestrator.asAdministrator,
      );
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("create:contract_action"),
      );
    });
  });

  describe("User who may change contracts", () => {
    test("Without the contract's code", async () => {
      const response = await post({});
      expect(response.status).toBe(400);
      expect((await response.json()).message).toBe(
        "Informe o código do contrato em source_code.",
      );
    });

    test("With an action the Terene does not know", async () => {
      const response = await post({
        source_code: 1,
        action: "approve_with_pending",
        status_seen: "approved",
      });
      expect(response.status).toBe(400);
      expect((await response.json()).message).toBe(
        "Informe a ação em action: collect_signature ou approve.",
      );
    });

    test("Without the status the screen showed", async () => {
      const response = await post({
        source_code: 1,
        action: "collect_signature",
      });
      expect(response.status).toBe(400);
      expect((await response.json()).message).toBe(
        "Informe em status_seen o status do contrato na tela.",
      );
    });

    test("With a contract no reading has seen", async () => {
      const response = await post({
        source_code: 999,
        action: "collect_signature",
        status_seen: "approved",
      });
      expect(response.status).toBe(404);
    });

    test("With a contract of a city the account does not see", async () => {
      const { cookie } = await orchestrator.createAuthenticatedUser({
        username: "aprovaalfa",
        features: authorization.features.write,
        cities: [seed.CITY.code],
      });

      const response = await fetch(
        `${orchestrator.origin}/api/v1/contract-actions`,
        {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({
            source_code: 6,
            action: "collect_signature",
            status_seen: "approved",
          }),
        },
      );
      expect(response.status).toBe(404);
    });

    test("On a screen older than the contract's status", async () => {
      const response = await post({
        source_code: 3,
        action: "approve",
        status_seen: "pending",
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual(
        refused(
          "O status do contrato mudou desde que a tela foi aberta: era Com pendência, agora é Aprovado com pendência.",
        ),
      );
    });

    test("Approving a contract that is not approved with a pendência", async () => {
      for (const [code, status] of [
        [1, "approved"],
        [4, "pending"],
      ]) {
        const response = await post({
          source_code: code,
          action: "approve",
          status_seen: status,
        });
        expect(response.status).toBe(400);
        expect((await response.json()).message).toMatch(
          /^"Aprovar" não vale para um contrato /,
        );
      }
    });

    test("Sending to be signed a contract with a request already", async () => {
      const response = await post({
        source_code: 2,
        action: "collect_signature",
        status_seen: "approved",
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual(
        refused("O contrato já tem pedido de assinatura (Falta o comprador)."),
      );
    });

    test("Sending to be signed a contract that is not approved", async () => {
      const response = await post({
        source_code: 4,
        action: "collect_signature",
        status_seen: "pending",
      });
      expect(response.status).toBe(400);
      expect((await response.json()).message).toBe(
        '"Coletar assinatura" não vale para um contrato Com pendência.',
      );
    });

    test("Puts the action in the queue, once however many clicks", async () => {
      const response = await post({
        source_code: 3,
        action: "approve",
        status_seen: "approved_with_pending",
      });
      expect(response.status).toBe(201);

      const body = await response.json();
      expect(body).toEqual({
        id: body.id,
        source_code: 3,
        action: "approve",
        status: "queued",
        result: null,
        status_seen: "approved_with_pending",
        status_before: null,
        status_after: null,
        signature_before: null,
        signature_after: null,
        error: null,
        created_at: expect.stringMatching(ISO),
        started_at: null,
        finished_at: null,
      });

      const again = await post({
        source_code: 3,
        action: "approve",
        status_seen: "approved_with_pending",
      });
      expect(again.status).toBe(200);
      expect((await again.json()).id).toBe(body.id);

      const { rows } = await database.query({
        text: "SELECT contract_actions.requested_by, users.username FROM contract_actions JOIN users ON users.id = contract_actions.requested_by WHERE contract_actions.id = $1;",
        values: [body.id],
      });
      expect(rows[0].username).toBe("aprovador");
    });

    test("Refuses another action while one is on its way", async () => {
      const first = await post({
        source_code: 5,
        action: "approve",
        status_seen: "approved_with_pending",
      });
      expect(first.status).toBe(201);

      const second = await post({
        source_code: 5,
        action: "collect_signature",
        status_seen: "approved_with_pending",
      });
      expect(second.status).toBe(400);
      expect(await second.json()).toEqual({
        name: "ValidationError",
        message: "Já há outra ação em andamento neste contrato.",
        action: "Espere ela terminar.",
        status_code: 400,
      });
    });
  });
});
