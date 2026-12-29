import database from "#infra/database.js";
import authorization from "#models/authorization.js";
import orchestrator from "#tests/orchestrator.js";
import seed from "#tests/seed.js";

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const OTHER_CITY = { code: "20", name: "Cidade Beta" };
// Who has the contracts in review, as a reading saves it
const PAULA = { code: 501, name: "Paula Conferente" };

function approvedWith(code, integration) {
  return [
    code,
    "Residencial Alfa",
    `QD 01 LT ${code}`,
    "Ana",
    "Bia",
    "approved",
    "signed",
    null,
    null,
    { since: "2026-12-01T12:00:00Z", integration },
  ];
}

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
    // In review with one of the attendants: one to pass on, one to give back to the queue
    [10, "Residencial Alfa", "QD 01 LT 10", "Ana", PAULA, "in_review", null],
    [11, "Residencial Alfa", "QD 01 LT 11", "Ana", PAULA, "in_review", null],
    // Approved, by where each stands with the ERP: never sent, undone, sent and never seen
    approvedWith(12, "none"),
    approvedWith(13, "undone"),
    approvedWith(14, "integrated"),
    approvedWith(15, null),
    // Awaiting review, with no action asked for
    [16, "Residencial Alfa", "QD 01 LT 16", "Ana", null, "awaiting", null],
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
        "Informe a ação em action: assign ou release ou approve ou approve_with_pending ou integrate ou collect_signature ou cancel_signature.",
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

      test("A contract with a pendência", async () => {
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

      test("A contract in review, on a screen that did not show who has it now", async () => {
        for (const seen of [undefined, "Rafael Conferente"]) {
          const response = await post({
            source_code: 10,
            action: "assign",
            status_seen: "in_review",
            assignee: 502,
            reviewer_seen: seen,
            confirmed: true,
          });
          expect(response.status).toBe(400);
          expect(await response.json()).toEqual(
            refused(
              "O contrato mudou de atendente desde que a tela foi aberta.",
            ),
          );
        }
      });

      test("A contract in review, to who has it already", async () => {
        const response = await post({
          source_code: 10,
          action: "assign",
          status_seen: "in_review",
          assignee: 501,
          reviewer_seen: "Paula Conferente",
          confirmed: true,
        });
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({
          name: "ValidationError",
          message: "O contrato já está com a pessoa escolhida.",
          action: "Escolha outra pessoa, ou deixe o contrato como está.",
          status_code: 400,
        });
      });

      test("A contract in review, without confirming that it is taken from who has it", async () => {
        const response = await post({
          source_code: 10,
          action: "assign",
          status_seen: "in_review",
          assignee: 502,
          reviewer_seen: "Paula Conferente",
        });
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({
          name: "ValidationError",
          message:
            "O contrato está em conferência com outra pessoa: confirme que é para tirar dela.",
          action: 'Marque a confirmação na tela, ou envie "confirmed": true.',
          status_code: 400,
        });
      });

      test("A contract in review, confirmed: in the queue with the new attendant's name", async () => {
        const response = await post({
          source_code: 10,
          action: "assign",
          status_seen: "in_review",
          assignee: 502,
          reviewer_seen: "Paula Conferente",
          confirmed: true,
        });
        expect(response.status).toBe(201);
        expect(await response.json()).toMatchObject({
          action: "assign",
          status: "queued",
          status_seen: "in_review",
          assignee_name: "Rafael Conferente",
        });

        // Who had it stays with the action, for the worker to refuse it if someone else has it by then
        const { rows } = await database.query(`
          SELECT reviewer_seen, reviewer_seen_code FROM contract_actions
          WHERE contract_id = (SELECT id FROM contracts WHERE source_code = 10);
        `);
        expect(rows).toEqual([
          { reviewer_seen: "Paula Conferente", reviewer_seen_code: "501" },
        ]);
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

    describe("Giving back to the queue", () => {
      test("By an account that does not see the attendants", async () => {
        const { cookie } = await orchestrator.createAuthenticatedUser({
          username: "semverfila",
          features: authorization.features.write,
        });

        const response = await fetch(
          `${orchestrator.origin}/api/v1/contract-actions`,
          {
            method: "POST",
            headers: { "content-type": "application/json", cookie },
            body: JSON.stringify({
              source_code: 11,
              action: "release",
              status_seen: "in_review",
              confirmed: true,
            }),
          },
        );
        expect(response.status).toBe(403);
        expect((await response.json()).message).toBe(
          "Sua conta não vê os atendentes, então não pode devolver um atendimento para a fila.",
        );
      });

      test("A contract that is not in review", async () => {
        for (const [code, status, label] of [
          [16, "awaiting", "Aguardando conferência"],
          [4, "pending", "Com pendência"],
        ]) {
          const response = await post({
            source_code: code,
            action: "release",
            status_seen: status,
            confirmed: true,
          });
          expect(response.status).toBe(400);
          expect((await response.json()).message).toBe(
            `"Devolver para a fila" não vale para um contrato ${label}.`,
          );
        }
      });

      test("On a screen that did not show who has it now", async () => {
        const response = await post({
          source_code: 11,
          action: "release",
          status_seen: "in_review",
          confirmed: true,
        });
        expect(response.status).toBe(400);
        expect((await response.json()).message).toBe(
          "O contrato mudou de atendente desde que a tela foi aberta.",
        );
      });

      test("Without confirming that it is taken from who has it", async () => {
        const response = await post({
          source_code: 11,
          action: "release",
          status_seen: "in_review",
          reviewer_seen: "Paula Conferente",
        });
        expect(response.status).toBe(400);
        expect((await response.json()).message).toBe(
          "O contrato está em conferência com outra pessoa: confirme que é para tirar dela.",
        );
      });

      test("Confirmed: in the queue, with no attendant chosen", async () => {
        const response = await post({
          source_code: 11,
          action: "release",
          status_seen: "in_review",
          reviewer_seen: "Paula Conferente",
          confirmed: true,
        });
        expect(response.status).toBe(201);
        expect(await response.json()).toMatchObject({
          action: "release",
          status: "queued",
          result: null,
          assignee_name: null,
        });
      });
    });

    describe("Sending to the ERP", () => {
      test("A contract that is not approved", async () => {
        const response = await post({
          source_code: 4,
          action: "integrate",
          status_seen: "pending",
        });
        expect(response.status).toBe(400);
        expect((await response.json()).message).toBe(
          '"Integrar com o ERP" não vale para um contrato Com pendência.',
        );
      });

      test("A contract already in the ERP", async () => {
        const response = await post({
          source_code: 14,
          action: "integrate",
          status_seen: "approved",
        });
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual(
          refused("O contrato já está integrado com o ERP."),
        );
      });

      test("A contract whose integration was undone, without confirming it goes again", async () => {
        const response = await post({
          source_code: 13,
          action: "integrate",
          status_seen: "approved",
        });
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({
          name: "ValidationError",
          message:
            "A integração deste contrato com o ERP foi desfeita: confirme que é para integrar de novo.",
          action: 'Marque a confirmação na tela, ou envie "confirmed": true.',
          status_code: 400,
        });
      });

      test("Puts it in the queue with where the screen showed the contract with the ERP", async () => {
        for (const [code, seen, confirmed] of [
          [12, "none", false],
          [13, "undone", true],
          // Never seen in the list: the worker reads it before sending
          [15, "unchecked", false],
        ]) {
          const response = await post({
            source_code: code,
            action: "integrate",
            status_seen: "approved",
            ...(confirmed && { confirmed: true }),
          });
          expect(response.status).toBe(201);
          expect(await response.json()).toMatchObject({
            action: "integrate",
            status: "queued",
          });

          const { rows } = await database.query({
            text: `
              SELECT integration_seen FROM contract_actions
              WHERE contract_id = (SELECT id FROM contracts WHERE source_code = $1);`,
            values: [code],
          });
          expect(rows).toEqual([{ integration_seen: seen }]);
        }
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
