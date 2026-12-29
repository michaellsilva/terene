import { expect, test } from "@playwright/test";
import database from "#infra/database.js";
import authorization from "#models/authorization.js";
import actionSeed from "#tests/action-seed.js";
import person from "#tests/e2e/person.js";
import orchestrator from "#tests/orchestrator.js";
import seed from "#tests/seed.js";

const BETA = { code: "20", name: "Cidade Beta" };

// The audit is of the contracts approved on the day
const APPROVED_TODAY = { since: new Date().toISOString() };

const administrator = {
  email: "administradora@example.com",
  password: "senha-da-administradora",
};
const colleague = {
  email: "nova.conferente@example.com",
  password: "senha-da-conferente",
};

test.beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
  // A reading of two cities, so the users page lists them
  const readingId = await seed.insertDoneReading({
    cities: [seed.CITY, BETA],
    totals: [
      {
        city: seed.CITY.name,
        development: "Residencial Alfa",
        status: "approved",
        count: 100,
      },
      {
        city: BETA.name,
        development: "Jardim Delta",
        status: "approved",
        count: 20,
      },
    ],
  });
  // Two contracts approved today that the audit already read: one with something missing in the registration
  await seed.insertContracts(
    readingId,
    [
      [
        1,
        "Residencial Alfa",
        "QD 01 LT 02",
        "Corretor Um",
        "Atendente Ana",
        "approved",
        null,
        null,
        {
          verdict: "findings",
          findings: [
            { kind: "blank_field", id: "mother_name", label: "Nome da mãe" },
            { kind: "second_address", state: "blank" },
          ],
        },
        APPROVED_TODAY,
      ],
      [
        2,
        "Residencial Alfa",
        "QD 01 LT 01",
        "Corretor Um",
        "Atendente Ana",
        "approved",
        null,
        null,
        { verdict: "clear" },
        APPROVED_TODAY,
      ],
      // Contracts still on their way: one with nothing left to do, one with something to fix
      [
        3,
        "Residencial Alfa",
        "QD 02 LT 01",
        "Corretor Um",
        "Atendente Ana",
        "pending",
        "signed",
        {
          items: [],
          last_message: { from: "broker", at: "2026-12-02T12:00:00.000Z" },
        },
        { verdict: "clear" },
      ],
      [
        4,
        "Residencial Alfa",
        "QD 02 LT 02",
        "Corretor Um",
        "Atendente Ana",
        "pending",
        "signed",
        { items: [] },
        {
          verdict: "findings",
          findings: [{ kind: "second_address", state: "blank" }],
        },
      ],
      // One the bot knows nothing of yet
      [
        5,
        "Residencial Alfa",
        "QD 02 LT 03",
        "Corretor Um",
        "Atendente Ana",
        "in_review",
      ],
    ],
    // Their chats and signatures were seen just now: older than a day, the bot would not count them
    { seenAt: new Date().toISOString() },
  );
  const { user: admin } = await orchestrator.createAuthenticatedUser({
    username: "administradora",
    ...administrator,
    features: authorization.features.privileged,
  });
  // What was asked of the source system today: a contract directed to an attendant, and a request to
  // sign that was written and that the reading after it did not see
  await actionSeed.insertAction(5, {
    action: "assign",
    at: new Date(Date.now() - 60_000).toISOString(),
    by: admin.id,
    statusBefore: "awaiting",
    statusAfter: "in_review",
    assignee: { code: 501, name: "ATENDENTE ANA" },
  });
  await actionSeed.insertAction(1, {
    action: "collect_signature",
    status: "failed",
    written: true,
    by: admin.id,
    statusBefore: "approved",
    statusAfter: "approved",
    signatureBefore: "not_sent",
    signatureAfter: "not_sent",
    error: {
      name: "SourceError",
      message:
        "O sistema de origem respondeu que mandou, mas o pedido de assinatura não aparece.",
      action: "Confira o contrato no sistema de origem.",
    },
  });
  // A new account starts with no city
  await orchestrator.createAuthenticatedUser({
    username: "nova.conferente",
    ...colleague,
    cities: [],
  });
});

test.describe("An administrator", () => {
  test("Gives a new colleague a city, lets them search and see the attendants, and opens the audit", async ({
    page: colleaguePage,
    browser,
  }) => {
    // Two people, each in a browser of their own
    const adminContext = await browser.newContext({
      baseURL: test.info().project.use.baseURL,
    });
    const adminPage = await adminContext.newPage();
    const colleagueRow = adminPage
      .getByRole("row")
      .filter({ hasText: "nova.conferente" });

    await test.step("The colleague logs in and sees no city yet", async () => {
      await colleaguePage.goto("/");
      await person.logIn(colleaguePage, colleague);

      await expect(
        colleaguePage.getByText("Sua conta ainda não vê nenhuma cidade."),
      ).toBeVisible();
    });

    await test.step("The administrator opens Usuários and gives the colleague one city", async () => {
      await adminPage.goto("/");
      await person.logIn(adminPage, administrator);
      await adminPage.getByRole("link", { name: "Usuários" }).click();

      await expect(
        adminPage.getByRole("heading", { name: "Usuários" }),
      ).toBeVisible();
      await person.expectToFitPhone(adminPage);

      await colleagueRow
        .getByRole("checkbox", { name: seed.CITY.name })
        .check();
      await colleagueRow.getByRole("button", { name: "Salvar" }).click();

      await expect(colleagueRow.getByRole("status")).toHaveText("Salvo.");
    });

    await test.step("The colleague sees that city only, and may not read it again", async () => {
      await colleaguePage.reload();

      await expect(
        colleaguePage.getByRole("heading", { name: "Residencial Alfa" }),
      ).toBeVisible();
      await expect(colleaguePage.getByText("Jardim Delta")).toHaveCount(0);
      await expect(
        colleaguePage.getByRole("button", { name: "Ler agora" }),
      ).toHaveCount(0);
    });

    await test.step("The administrator lets the colleague search", async () => {
      await colleagueRow
        .getByRole("checkbox", { name: "nova.conferente pode buscar" })
        .check();
      await colleagueRow.getByRole("button", { name: "Salvar" }).click();

      await expect(colleagueRow.getByRole("status")).toHaveText("Salvo.");
    });

    await test.step("The colleague may now read the source system again", async () => {
      await colleaguePage.reload();

      await expect(
        colleaguePage.getByRole("button", { name: "Ler agora" }),
      ).toBeVisible();
    });

    await test.step("The colleague sees the contracts, but not who has each one", async () => {
      await colleaguePage.goto("/contratos?status=pending");

      await expect(
        colleaguePage.getByRole("columnheader", { name: "Corretor" }),
      ).toBeVisible();
      await expect(
        colleaguePage.getByRole("columnheader", { name: "Atendente" }),
      ).toHaveCount(0);
      await expect(colleaguePage.getByText("Atendente Ana")).toHaveCount(0);
    });

    await test.step("The administrator lets the colleague see the attendants", async () => {
      await colleagueRow
        .getByRole("checkbox", { name: "nova.conferente vê atendentes" })
        .check();
      await colleagueRow.getByRole("button", { name: "Salvar" }).click();

      await expect(colleagueRow.getByRole("status")).toHaveText("Salvo.");
    });

    await test.step("The colleague now sees who has each contract", async () => {
      await colleaguePage.reload();

      await expect(
        colleaguePage.getByRole("columnheader", { name: "Atendente" }),
      ).toBeVisible();
      await expect(
        colleaguePage.getByRole("cell", { name: "Atendente Ana" }),
      ).toHaveCount(2);
    });

    await test.step("The administrator opens the bot's dashboard, sees what to do now and sends the bot what it cannot tell", async () => {
      await adminPage.goto("/");
      await adminPage.getByRole("link", { name: "Bot de conferência" }).click();

      await expect(
        adminPage.getByRole("heading", { name: "Bot de conferência" }),
      ).toBeVisible();
      await expect(
        adminPage.getByRole("region", { name: "Pode aprovar" }),
      ).toContainText("QD 02 LT 01");
      await expect(
        adminPage.getByRole("region", { name: "Tem pendência, por corretor" }),
      ).toContainText("Endereço secundário");

      const unknown = adminPage.getByRole("region", { name: "Não sei" });

      await unknown.getByRole("button", { name: "Conferir 1 agora" }).click();
      await expect(unknown).toContainText(
        "O bot vai ler 1 contrato no sistema de origem.",
      );
      await unknown.getByRole("button", { name: "Mandar para a fila" }).click();

      await expect(
        adminPage.getByText("1 contrato foi para a fila do bot."),
      ).toBeVisible();
      await expect(
        adminPage.getByRole("region", { name: "Fila do bot" }),
      ).toContainText("QD 02 LT 03");
      await expect(unknown.getByRole("button")).toHaveCount(0);
    });

    await test.step("The administrator opens the audit of the approved ones and sees what is missing in a registration", async () => {
      await adminPage
        .getByRole("link", { name: /^Auditoria dos aprovados/ })
        .click();

      await expect(adminPage).toHaveURL(/\/bot\/auditoria$/);

      const found = adminPage
        .getByRole("row")
        .filter({ hasText: "QD 01 LT 02" });

      await expect(found).toContainText("Nome da mãe em branco");
      await expect(found).toContainText("Endereço secundário em branco");
      await expect(adminPage.getByText("QD 01 LT 01")).toHaveCount(0);

      await adminPage.getByRole("link", { name: /^Sem achados/ }).click();

      await expect(
        adminPage.getByRole("row").filter({ hasText: "QD 01 LT 01" }),
      ).toContainText("Sem achados");
    });

    await test.step("The administrator asks for an audit of the approved ones", async () => {
      await adminPage
        .getByRole("button", { name: "Auditar aprovados do dia" })
        .click();

      await expect(
        adminPage.getByRole("button", { name: "Auditando…" }),
      ).toBeDisabled();

      const runs = await database.query(
        "SELECT scope, status FROM audit_runs;",
      );
      expect(runs.rows).toEqual([{ scope: "approved", status: "queued" }]);
    });

    await test.step("The administrator opens the bot's opinions and sees which contract can be approved", async () => {
      await adminPage.getByRole("link", { name: /^Parecer/ }).click();

      await expect(adminPage).toHaveURL(/\/bot\/parecer$/);
      // The text as it is on the screen, where the opinion and when the registration was read are two lines
      await expect(
        adminPage.getByRole("row").filter({ hasText: "QD 02 LT 01" }),
      ).toContainText("Pode aprovar Cadastro lido em", { useInnerText: true });
      await expect(
        adminPage.getByRole("row").filter({ hasText: "QD 02 LT 01" }),
      ).toContainText("Corretor respondeu em 02/12 às 09h00");
      await expect(adminPage.getByText("QD 02 LT 02")).toHaveCount(0);

      await adminPage.getByRole("link", { name: /^Tem pendência/ }).click();

      await expect(
        adminPage.getByRole("row").filter({ hasText: "QD 02 LT 02" }),
      ).toContainText("Endereço secundário em branco");
    });

    await test.step("The administrator searches all the opinions for one contract", async () => {
      await adminPage.getByRole("link", { name: /^Todos \d/ }).click();
      await expect(
        adminPage.getByRole("row").filter({ hasText: "QD 02 LT 01" }),
      ).toBeVisible();

      await adminPage.getByLabel("Buscar na lista").fill("QD 02 LT 02");

      await expect(
        adminPage.getByRole("row").filter({ hasText: "QD 02 LT 02" }),
      ).toBeVisible();
      await expect(
        adminPage.getByRole("row").filter({ hasText: "QD 02 LT 01" }),
      ).toHaveCount(0);
    });

    await test.step("The pages of the bot fit the administrator's phone", async () => {
      for (const path of [
        "/bot",
        "/bot/conferir",
        "/bot/parecer",
        "/bot/auditoria",
        "/bot/atendimento",
      ]) {
        await adminPage.goto(path);
        await person.expectToFitPhone(adminPage);
      }
    });

    await test.step("The administrator opens Ações and sees what was asked of the source system today, what to check first", async () => {
      await adminPage.goto("/");
      await adminPage.getByRole("link", { name: "Ações" }).click();

      await expect(
        adminPage.getByRole("heading", { name: "Ações" }),
      ).toBeVisible();

      // The header's row and one for each action
      const rows = adminPage.getByRole("row");

      await expect(rows).toHaveCount(3);
      await expect(rows.nth(1)).toContainText("QD 01 LT 02");
      await expect(rows.nth(1)).toContainText("Enviar para assinatura");
      await expect(rows.nth(1)).toContainText("Não confirmada");
      await expect(rows.nth(1)).toContainText(
        "Confira o contrato no sistema de origem.",
      );
      await expect(rows.nth(2)).toContainText("administradora");
      await expect(rows.nth(2)).toContainText("Direcionar atendimento");
      await expect(rows.nth(2)).toContainText("para Atendente Ana");
      await expect(rows.nth(2)).toContainText(
        "Aguardando conferência → Em conferência",
      );

      await adminPage.getByRole("link", { name: /^Feita/ }).click();

      await expect(rows).toHaveCount(2);
      await expect(rows.nth(1)).toContainText("QD 02 LT 03");
      await expect(
        adminPage.getByRole("button", { name: "Baixar PDF" }),
      ).toBeVisible();

      await person.expectToFitPhone(adminPage);
    });

    await test.step("The colleague may not open the users page, the audit or the actions", async () => {
      await expect(
        colleaguePage.getByRole("link", { name: "Usuários" }),
      ).toHaveCount(0);

      await colleaguePage.goto("/usuarios");

      await expect(
        colleaguePage.getByText(
          "Sua conta não tem permissão para ver esta tela. Peça a um administrador.",
        ),
      ).toBeVisible();
      await expect(
        colleaguePage.getByRole("link", { name: "Bot de conferência" }),
      ).toHaveCount(0);

      await colleaguePage.goto("/bot/auditoria");

      await expect(
        colleaguePage.getByText(
          "Sua conta não tem permissão para ver esta tela. Peça a um administrador.",
        ),
      ).toBeVisible();
      await expect(
        colleaguePage.getByRole("link", { name: "Ações" }),
      ).toHaveCount(0);

      await colleaguePage.goto("/acoes");

      await expect(
        colleaguePage.getByRole("heading", { name: "Ações" }),
      ).toBeVisible();
      await expect(
        colleaguePage.getByText(
          "Sua conta não tem permissão para ver esta tela. Peça a um administrador.",
        ),
      ).toBeVisible();
      await expect(colleaguePage.getByRole("table")).toHaveCount(0);
    });

    await adminContext.close();
  });
});
