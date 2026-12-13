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
    [
      7,
      "Residencial Alfa",
      "QD 01 LT 07",
      "Ana",
      "Bia",
      "approved_with_pending",
      "company_only",
    ],
    [8, "Residencial Alfa", "QD 01 LT 08", "Ana", null, "awaiting", null],
    [9, "Residencial Alfa", "QD 01 LT 09", "Ana", "Bia", "pending", "signed"],
  ]);
  // Who may receive a contract of the city, as a menu opened on one read them
  await database.query(`
    INSERT INTO source_attendants (city_code, code, name, online)
    VALUES ('10', 501, 'Paula Conferente', true), ('10', 502, 'Rafael Conferente', false);
  `);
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
        action: "reject",
        status_seen: "approved",
      });
      expect(response.status).toBe(400);
      expect((await response.json()).message).toBe(
        "Informe a ação em action: assign ou approve ou approve_with_pending ou collect_signature ou cancel_signature.",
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

    test("Approving a contract already approved", async () => {
      const response = await post({
        source_code: 1,
        action: "approve",
        status_seen: "approved",
      });
      expect(response.status).toBe(400);
      expect((await response.json()).message).toBe(
        '"Aprovar" não vale para um contrato Aprovado.',
      );
    });

    test("Approving a contract without the broker's and the buyer's signatures", async () => {
      for (const [code, status, message] of [
        [
          3,
          "approved_with_pending",
          "Falta a assinatura do corretor e do comprador.",
        ],
        [
          4,
          "pending",
          "Não enviado para assinatura: falta a do corretor e a do comprador.",
        ],
        [8, "awaiting", "A assinatura ainda não foi lida."],
      ]) {
        const response = await post({
          source_code: code,
          action: "approve",
          status_seen: status,
        });
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual(refused(message));
      }
    });

    test("Approving with the pendência a contract already approved, or approved with one", async () => {
      for (const [code, status, label] of [
        [1, "approved", "Aprovado"],
        [3, "approved_with_pending", "Aprovado com pendência"],
      ]) {
        const response = await post({
          source_code: code,
          action: "approve_with_pending",
          status_seen: status,
        });
        expect(response.status).toBe(400);
        expect((await response.json()).message).toBe(
          `"Aprovar com pendência" não vale para um contrato ${label}.`,
        );
      }
    });

    test("Cancelling the signature of a contract never sent to be signed", async () => {
      const response = await post({
        source_code: 1,
        action: "cancel_signature",
        status_seen: "approved",
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual(
        refused("O contrato não tem pedido de assinatura para cancelar."),
      );
    });

    describe("Directing to an attendant", () => {
      test("Without the attendant chosen", async () => {
        const response = await post({
          source_code: 8,
          action: "assign",
          status_seen: "awaiting",
        });
        expect(response.status).toBe(400);
        expect((await response.json()).message).toBe(
          "Informe em assignee o código do assistente escolhido.",
        );
      });

      test("With someone out of the city's list", async () => {
        const response = await post({
          source_code: 8,
          action: "assign",
          status_seen: "awaiting",
          assignee: 999,
        });
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({
          name: "ValidationError",
          message:
            "O assistente escolhido não está na lista do grupo de conferência da cidade.",
          action: "Feche o menu e abra de novo para ler a lista.",
          status_code: 400,
        });
      });

      test("By an account that does not see the attendants", async () => {
        const { cookie } = await orchestrator.createAuthenticatedUser({
          username: "semverate",
          features: authorization.features.write,
        });

        const response = await fetch(
          `${orchestrator.origin}/api/v1/contract-actions`,
          {
            method: "POST",
            headers: { "content-type": "application/json", cookie },
            body: JSON.stringify({
              source_code: 8,
              action: "assign",
              status_seen: "awaiting",
              assignee: 501,
            }),
          },
        );
        expect(response.status).toBe(403);
        expect((await response.json()).message).toBe(
          "Sua conta não vê os atendentes, então não pode direcionar um atendimento.",
        );
      });

      test("A contract that is not awaiting review", async () => {
        const response = await post({
          source_code: 4,
          action: "assign",
          status_seen: "pending",
          assignee: 501,
        });
        expect(response.status).toBe(400);
        expect((await response.json()).message).toBe(
          '"Direcionar atendimento" não vale para um contrato Com pendência.',
        );
      });

      test("Puts it in the queue with the attendant's name", async () => {
        const response = await post({
          source_code: 8,
          action: "assign",
          status_seen: "awaiting",
          assignee: 502,
        });
        expect(response.status).toBe(201);
        expect(await response.json()).toMatchObject({
          action: "assign",
          status: "queued",
          assignee_name: "Rafael Conferente",
        });
      });
    });

    test("Approving with the pendência, then sending to be signed", async () => {
      const response = await post({
        source_code: 9,
        action: "approve_with_pending",
        status_seen: "pending",
        then_collect: true,
      });
      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({
        action: "approve_with_pending",
        status: "queued",
        then_collect: true,
        follows_id: null,
      });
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
        '"Enviar para assinatura" não vale para um contrato Com pendência.',
      );
    });

    test("Puts the action in the queue, once however many clicks", async () => {
      const response = await post({
        source_code: 7,
        action: "approve",
        status_seen: "approved_with_pending",
      });
      expect(response.status).toBe(201);

      const body = await response.json();
      expect(body).toEqual({
        id: body.id,
        source_code: 7,
        action: "approve",
        status: "queued",
        result: null,
        status_seen: "approved_with_pending",
        status_before: null,
        status_after: null,
        signature_before: null,
        signature_after: null,
        assignee_name: null,
        then_collect: false,
        follows_id: null,
        followed_by: null,
        error: null,
        created_at: expect.stringMatching(ISO),
        started_at: null,
        finished_at: null,
      });

      const again = await post({
        source_code: 7,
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
        action: "collect_signature",
        status_seen: "approved_with_pending",
      });
      expect(first.status).toBe(201);

      const second = await post({
        source_code: 5,
        action: "approve_with_pending",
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
