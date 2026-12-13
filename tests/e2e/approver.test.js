import { expect, test } from "@playwright/test";
import authorization from "#models/authorization.js";
import person from "#tests/e2e/person.js";
import fakeSource from "#tests/fake-source.js";
import orchestrator from "#tests/orchestrator.js";

const {
  STATUS,
  REQUEST,
  SIGNATURE,
  sourceContract,
  sourceProposal,
  signersOf,
} = fakeSource;

// Approved with a pendência: one the broker and the buyer signed, one the buyer did not. Approved: one
// never sent to be signed. Awaiting review: one nobody took. In review: one to approve with its pendência.
const CONTRACTS = [
  sourceContract(1, { review: { status: STATUS.approvedWithPending } }),
  sourceContract(2, { review: { status: STATUS.approvedWithPending } }),
  sourceContract(3, { review: { status: STATUS.approved } }),
  sourceContract(4, { review: { status: STATUS.awaiting }, reviewer: null }),
  sourceContract(5, { review: { status: STATUS.inReview } }),
];

const approver = {
  email: "aprovadora@example.com",
  password: "senha-da-aprovadora",
};

let source;
let worker;

test.beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
  // An administrator, as the one account with the feature in production: she also searches the source
  // system, so opening a menu reads the contract again, sees the attendants, to direct a contract to
  // one of them, and sees the review bot, which checks a contract on its way when its menu opens
  await orchestrator.createAuthenticatedUser({
    username: "aprovadora",
    ...approver,
    features: [
      ...authorization.features.write,
      ...authorization.features.search,
      ...authorization.features.privileged,
    ],
  });

  source = await fakeSource.start();
  source.setContracts(CONTRACTS);
  source.setProposals([
    sourceProposal(1, [[101, REQUEST.open]]),
    sourceProposal(2, [[102, REQUEST.open]]),
    sourceProposal(3),
    sourceProposal(4),
    sourceProposal(5),
  ]);
  source.setSignatures(
    101,
    signersOf({ broker: SIGNATURE.signed, buyer: SIGNATURE.signed }),
  );
  source.setSignatures(
    102,
    signersOf({ broker: SIGNATURE.signed, buyer: SIGNATURE.waiting }),
  );

  // The writes on, against the fake source only
  worker = await orchestrator.startWorker({ env: { SOURCE_WRITES: "on" } });

  const reading = await orchestrator.requestReading();
  await orchestrator.waitForReading(reading.id);
  const sweep = await orchestrator.requestSignatureSweep();
  await orchestrator.waitForSignatureSweep(sweep.id);
});

test.afterAll(async () => {
  await orchestrator.stopWorker(worker);
  await source.close();
});

// Opens a contract's menu and waits for the contract to be read again
async function openMenu(page, unit) {
  await page.getByRole("button", { name: `Ações: ${unit}` }).click();
  const menu = page.getByRole("menu", { name: `Ações de ${unit}` });
  await expect(menu.getByRole("status").first()).toContainText("Lido em");
  return menu;
}

test.describe("A person who may change contracts in the source system", () => {
  test("Directs, approves, sends to be signed and cancels, one contract at a time, after confirming", async ({
    page,
  }) => {
    await test.step("Opens the contracts approved with a pendência", async () => {
      await page.goto("/contratos?status=approved_with_pending&assinatura=all");
      await person.logIn(page, approver);

      await expect(
        page.getByRole("heading", { name: /^Aprovado com pendência/ }),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Ações: QD 01 LT 01" }),
      ).toBeVisible();
    });

    await test.step("Opens the menu and the confirmation and gives up: nothing changes", async () => {
      const menu = await openMenu(page, "QD 01 LT 01");
      const approve = menu.getByRole("menuitem", {
        name: "Aprovar",
        exact: true,
      });
      await expect(approve).toHaveAccessibleDescription(
        "O corretor e o comprador assinaram",
      );
      await approve.click();

      const dialog = page.getByRole("dialog", {
        name: "Aprovar QD 01 LT 01?",
      });
      await expect(dialog).toBeVisible();
      await expect(dialog).toContainText("em nome do usuário do Terene");

      await dialog.getByRole("button", { name: "Cancelar" }).click();

      await expect(dialog).toBeHidden();
      expect(source.state.writes).toEqual([]);
    });

    await test.step("Approves a contract the broker and the buyer signed", async () => {
      const menu = await openMenu(page, "QD 01 LT 01");
      await menu
        .getByRole("menuitem", { name: "Aprovar", exact: true })
        .click();
      await page
        .getByRole("dialog", { name: "Aprovar QD 01 LT 01?" })
        .getByRole("button", { name: "Aprovar" })
        .click();

      await expect(
        page.getByText("QD 01 LT 01 foi aprovado no sistema de origem."),
      ).toBeVisible();
      expect(source.state.writes).toEqual([
        { kind: "approve", codes: [1], byAdmin: true },
      ]);
    });

    await test.step("Cannot approve one the buyer did not sign, and cancels its request", async () => {
      const menu = await openMenu(page, "QD 01 LT 02");
      const approve = menu.getByRole("menuitem", {
        name: "Aprovar",
        exact: true,
      });
      await expect(approve).toBeDisabled();
      await expect(approve).toHaveAccessibleDescription(
        "Falta a assinatura do comprador",
      );

      await menu.getByRole("menuitem", { name: "Cancelar assinatura" }).click();
      const dialog = page.getByRole("dialog", {
        name: "Cancelar a assinatura de QD 01 LT 02?",
      });
      await expect(dialog).toContainText(
        "Como está hoje: o corretor assinou, falta o comprador.",
      );
      await dialog.getByRole("button", { name: "Cancelar assinatura" }).click();

      await expect(
        page.getByText("O pedido de assinatura de QD 01 LT 02 foi cancelado."),
      ).toBeVisible();
      expect(source.state.writes.at(-1)).toEqual({
        kind: "cancel-signing",
        request: 102,
      });
    });

    await test.step("Directs a contract awaiting review to an attendant", async () => {
      await page.goto("/contratos?status=awaiting");
      await expect(
        page.getByRole("heading", { name: /^Aguardando conferência/ }),
      ).toBeVisible();

      const menu = await openMenu(page, "QD 01 LT 04");
      const direct = menu.getByRole("menuitem", {
        name: "Direcionar atendimento",
      });
      await expect(direct).toHaveAccessibleDescription(
        "Para um assistente do grupo de conferência de Cidade Alfa",
      );
      await direct.click();
      const dialog = page.getByRole("dialog", {
        name: "Direcionar QD 01 LT 04?",
      });
      await dialog.getByLabel("Para quem").selectOption("Rafael Conferente");
      await dialog.getByRole("button", { name: "Direcionar" }).click();

      await expect(
        page.getByText("QD 01 LT 04 foi direcionado a Rafael Conferente."),
      ).toBeVisible();
      expect(source.state.writes.at(-1)).toEqual({
        kind: "assign",
        sale: 4,
        take: true,
        user: 502,
      });
    });

    await test.step("Approves one in review with its pendência, then sends it to be signed", async () => {
      await page.goto("/contratos?status=in_review");
      await expect(
        page.getByRole("heading", { name: /^Em conferência/ }),
      ).toBeVisible();

      const menu = await openMenu(page, "QD 01 LT 05");
      // The bot reads the registration again and gives its opinion while the menu is open
      const bot = menu.getByRole("status", { name: "Parecer do bot" });
      await expect(bot).toContainText("Bot: ");
      await expect(bot).toContainText("Conferido pelo bot em", {
        timeout: 30_000,
      });
      await expect(
        menu.getByRole("menuitem", { name: "Enviar para assinatura" }),
      ).toHaveAccessibleDescription(
        "Só depois de aprovado, com ou sem pendência",
      );
      await menu
        .getByRole("menuitem", { name: "Aprovar com pendência" })
        .click();
      const dialog = page.getByRole("dialog", {
        name: "Aprovar com pendência QD 01 LT 05?",
      });
      await dialog.getByLabel("Depois, mandar para assinatura").check();
      await dialog
        .getByRole("button", { name: "Aprovar com pendência" })
        .click();

      await expect(
        page.getByText(
          "QD 01 LT 05 foi aprovado com pendência e mandado para assinatura.",
        ),
      ).toBeVisible();
      expect(source.state.writes.slice(-2)).toEqual([
        { kind: "approve-with-pending", code: 5 },
        { kind: "start-signing", sale: 5, document: 7005, signers: [1, 2] },
      ]);
    });

    await test.step("Sends to be signed an approved contract never sent", async () => {
      await page.goto("/contratos?status=approved&assinatura=all");
      await expect(
        page.getByRole("heading", { name: /^Aprovado \d+ contratos?$/ }),
      ).toBeVisible();

      const menu = await openMenu(page, "QD 01 LT 03");
      await menu
        .getByRole("menuitem", { name: "Enviar para assinatura" })
        .click();
      const dialog = page.getByRole("dialog", {
        name: "Mandar QD 01 LT 03 para assinatura?",
      });
      await expect(dialog).toContainText("Os links vão por e-mail");
      await dialog
        .getByRole("button", { name: "Enviar para assinatura" })
        .click();

      await expect(
        page.getByText("QD 01 LT 03 foi mandado para assinatura."),
      ).toBeVisible();
      expect(source.state.writes.at(-1)).toEqual({
        kind: "start-signing",
        sale: 3,
        document: 7003,
        signers: [1, 2],
      });
    });
  });
});
