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
// never sent to be signed, nor to the ERP. Awaiting review: one nobody took, to direct by hand, and three
// to hand out, with one more in another city. In review: one to approve with its pendência. With a
// pendência: one, which is neither passed on nor given back.
const CONTRACTS = [
  sourceContract(1, { review: { status: STATUS.approvedWithPending } }),
  sourceContract(2, { review: { status: STATUS.approvedWithPending } }),
  sourceContract(3, { review: { status: STATUS.approved } }),
  sourceContract(4, { review: { status: STATUS.awaiting }, reviewer: null }),
  sourceContract(5, { review: { status: STATUS.inReview } }),
  ...[6, 7, 8].map((id) =>
    sourceContract(id, { review: { status: STATUS.awaiting }, reviewer: null }),
  ),
  sourceContract(21, {
    city: { id: "20", name: "Cidade Beta" },
    development: { id: 7, name: "Jardim Beta" },
    review: { status: STATUS.awaiting },
    reviewer: null,
  }),
  sourceContract(10, { review: { status: STATUS.pending } }),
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
  // The approved one was never sent to the ERP
  source.setIntegrations(3, []);
  // Two contracts in review at once for each person, and only one for the first attendant
  source.setReviewLimits({
    general: 2,
    own: { 501: 1 },
    teams: {
      501: ["Equipe Alfa"],
      502: ["Equipe Alfa", "Equipe Beta"],
      504: ["Equipe Alfa"],
    },
  });
  source.setSignatures(
    101,
    signersOf({ broker: SIGNATURE.signed, buyer: SIGNATURE.signed }),
  );
  source.setSignatures(
    102,
    signersOf({ broker: SIGNATURE.signed, buyer: SIGNATURE.waiting }),
  );

  // The writes on, the ones of the contract's menu too, against the fake source only
  worker = await orchestrator.startWorker({
    env: {
      SOURCE_WRITES: "on",
      SOURCE_MENU_WRITES: "on",
      SOURCE_CITIES: "10,20",
    },
  });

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
  test("Directs, approves, sends to the ERP and to be signed, cancels, passes on and gives back, one contract at a time, after confirming", async ({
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

    await test.step("Sends to the ERP the approved contract that was never sent", async () => {
      const menu = await openMenu(page, "QD 01 LT 03");
      const integrate = menu.getByRole("menuitem", {
        name: "Integrar com o ERP",
      });
      await expect(integrate).toHaveAccessibleDescription(
        "Sem integração: manda o contrato para o ERP",
      );
      await integrate.click();
      const dialog = page.getByRole("dialog", {
        name: "Integrar QD 01 LT 03 com o ERP?",
      });
      await expect(dialog).toContainText("Pode levar alguns minutos");
      await dialog.getByRole("button", { name: "Integrar com o ERP" }).click();

      await expect(
        page.getByText("QD 01 LT 03 foi integrado com o ERP."),
      ).toBeVisible();
      expect(source.state.writes.at(-1)).toEqual({
        kind: "integrate",
        sale: 3,
      });

      // Once in the ERP, the menu says so and does not offer it again
      const after = await openMenu(page, "QD 01 LT 03");
      const again = after.getByRole("menuitem", { name: "Integrar com o ERP" });
      await expect(again).toBeDisabled();
      await expect(again).toHaveAccessibleDescription(
        "O contrato já está integrado com o ERP",
      );
      await page.keyboard.press("Escape");
    });

    await test.step("Hands out the contracts awaiting review of one of the cities among who is online and reviewing, each within their limit", async () => {
      // By now two attendants are online and a third of the same team is not
      source.setAttendants([
        fakeSource.attendant(501, "Paula Conferente", { online: true }),
        fakeSource.attendant(502, "Rafael Conferente", { online: true }),
        fakeSource.attendant(503, "Corretor Qualquer", { isAttendant: false }),
        fakeSource.attendant(504, "Silvio Conferente"),
      ]);
      source.setAttendants(
        [fakeSource.attendant(501, "Paula Conferente", { online: true })],
        { city: "20" },
      );
      await page.goto("/contratos?status=awaiting");
      await expect(
        page.getByRole("heading", { name: /^Aguardando conferência/ }),
      ).toBeVisible();

      // One more was sent for review since the reading, and the window finds it by itself
      source.setContracts([
        ...source.state.contracts,
        sourceContract(9, {
          review: { status: STATUS.awaiting },
          reviewer: null,
        }),
      ]);

      await page.getByRole("button", { name: "Distribuir" }).click();
      const dialog = page.getByRole("dialog", {
        name: "Distribuir os contratos de 2 cidades",
      });
      await expect(dialog).toContainText("5 contratos aguardando conferência", {
        timeout: 30_000,
      });
      await expect(
        dialog.getByRole("list", { name: "Quem recebe" }),
      ).toBeVisible();
      // Once each, with the cities each one receives from
      await expect(
        dialog.getByRole("listitem").filter({ hasText: "Rafael Conferente" }),
      ).toContainText("só Cidade Alfa");

      // One city is left out
      await dialog.getByRole("checkbox", { name: "Cidade Beta · 1" }).uncheck();
      await expect(dialog).toContainText("4 contratos aguardando conferência");

      // Only the review team's attendants, not everyone the source lists
      await expect(dialog).not.toContainText("Corretor Qualquer");

      // Only who is online receives: who is offline is on the list and cannot be picked
      await expect(
        dialog.getByRole("checkbox", { name: /Silvio Conferente/ }),
      ).toBeDisabled({ timeout: 30_000 });
      await expect(
        dialog.getByRole("listitem").filter({ hasText: "Silvio Conferente" }),
      ).toContainText("offline");

      // Someone who is online and not reviewing today, marked and marked back
      const rafael = dialog.getByRole("checkbox", {
        name: /Rafael Conferente/,
      });
      await dialog
        .getByRole("button", {
          name: "Marcar que Rafael Conferente não está conferindo",
        })
        .click();
      await expect(rafael).toBeDisabled();
      await expect(
        dialog.getByRole("button", { name: "Equipe Alfa · 1" }),
      ).toBeVisible();
      await dialog
        .getByRole("button", {
          name: "Marcar que Rafael Conferente voltou a conferir",
        })
        .click();
      await expect(rafael).toBeEnabled();

      // A whole team at once: the two of its three who are online
      await dialog.getByRole("button", { name: "Equipe Alfa · 2" }).click();
      await expect(
        dialog.getByRole("checkbox", { name: /Paula Conferente/ }),
      ).toBeChecked();
      await expect(rafael).toBeChecked();

      // Paula may have one in review; Rafael two, and already has the one directed to him above
      const confirm = dialog.getByRole("button", {
        name: "Distribuir 2 contratos",
      });
      await expect(confirm).toBeEnabled({ timeout: 30_000 });
      await expect(dialog).toContainText(
        "2 de 4 contratos para 2 pessoas. 2 ficam em Aguardando: ninguém mais tem vaga.",
      );
      await expect(dialog).toContainText("1 em conferência · limite 2");

      // The window fits a phone's screen
      await person.onPhone(page, async () => {
        const box = await dialog.boundingBox();
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(390);
        expect(
          await dialog.evaluate(
            (element) => element.scrollWidth <= element.clientWidth,
          ),
        ).toBe(true);
      });

      // Paula gives hers back in the source system as soon as she gets it, before the page has the queue
      // read again
      await page.route(
        "**/api/v1/review-queue-refreshes",
        async (route) => {
          Object.assign(
            source.state.contracts.find((item) => item.id === 6),
            { review: { status: STATUS.awaiting }, reviewer: null },
          );
          await route.continue();
        },
        { times: 1 },
      );
      await confirm.click();

      await expect(
        page.getByText(
          "2 contratos direcionados em Cidade Alfa: Paula Conferente 1, Rafael Conferente 1. 2 contratos ficaram em Aguardando: ninguém tinha vaga. 1 contrato já voltou para a fila: QD 01 LT 06 (estava com Paula Conferente).",
        ),
      ).toBeVisible({ timeout: 60_000 });
      expect(source.state.writes.slice(-2)).toEqual([
        { kind: "assign", sale: 6, take: true, user: 501 },
        { kind: "assign", sale: 7, take: true, user: 502 },
      ]);
      // The one nobody had room for is still in the list
      await expect(
        page.getByRole("button", { name: "Ações: QD 01 LT 08" }),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Ações: QD 01 LT 07" }),
      ).toBeHidden();
      // The one that came back says who had it, in the list and in the window
      await expect(
        page.getByRole("row").filter({ hasText: "estava com" }),
      ).toContainText("Paula Conferente");
      await page.getByRole("button", { name: "Distribuir" }).click();
      await expect(dialog).toContainText(
        "1 contrato voltou para a fila e não vai de novo para a mesma pessoa",
      );
      await expect(
        dialog.getByText("QD 01 LT 06 · Cidade Alfa · estava com"),
      ).toBeVisible();
      await dialog.getByRole("button", { name: "Cancelar" }).click();
      await expect(dialog).toBeHidden();
    });

    await test.step("Hands the one left awaiting to the bot, changes its greeting, lets it check, asks the broker for something it did not see and stops it", async () => {
      await page.goto("/bot/atendimento");
      await expect(
        page.getByRole("heading", { name: /^Aguardando conferência/ }),
      ).toBeVisible();

      await page
        .getByRole("button", { name: "Deixar o contrato 8 com o bot" })
        .click();
      await page.getByRole("button", { name: "Confirmar" }).click();
      await expect(
        page.getByRole("heading", { name: /^Com o bot: QD 01 LT 08/ }),
      ).toBeVisible();

      // Taken for the robot's account, the bot waits for the go-ahead to write in the chat
      const message = page.getByLabel(
        "Mensagem no chat do contrato, em nome da conta do bot",
      );
      await expect(message).toBeVisible({ timeout: 30_000 });
      await message.fill("Olá! Comecei a conferência deste contrato.");
      await page.getByRole("button", { name: "Escrever no chat" }).click();

      // Then it checks the contract by itself and stops at what it cannot settle
      await expect(page.getByText(/^O bot achou algo a resolver/)).toBeVisible({
        timeout: 60_000,
      });
      expect(source.state.writes.slice(-2)).toEqual([
        { kind: "take", sale: 8 },
        {
          kind: "chat",
          sale: 8,
          body: "Olá! Comecei a conferência deste contrato.",
        },
      ]);

      // Something the person saw and the bot did not: their own words go to the broker, and it waits
      await page.getByRole("button", { name: "Pedir correção" }).click();
      await page
        .getByLabel(/^O que o corretor precisa corrigir/)
        .fill("Falta corrigir a data do casamento.");
      await page.getByRole("button", { name: "Pedir ao corretor" }).click();
      await expect(page.getByText("Esperando o corretor…")).toBeVisible({
        timeout: 30_000,
      });
      expect(source.state.writes.at(-1)).toEqual({
        kind: "chat",
        sale: 8,
        body: "Falta corrigir a data do casamento.",
      });

      await page.getByRole("button", { name: "Parar o bot" }).click();
      await page.getByRole("button", { name: "Parar", exact: true }).click();
      await expect(
        page.getByRole("heading", { name: "Últimos atendimentos" }),
      ).toBeVisible({ timeout: 30_000 });
      await expect(page.getByText("Parado por uma pessoa")).toBeVisible();
      expect(source.state.writes.at(-1).kind).toBe("chat");
    });

    await test.step("Sees why a contract with a pendência is neither passed on nor given back", async () => {
      const writes = source.state.writes.length;
      await page.goto("/contratos?status=pending");
      await expect(
        page.getByRole("heading", { name: /^Com pendência/ }),
      ).toBeVisible();

      const menu = await openMenu(page, "QD 01 LT 10");
      const direct = menu.getByRole("menuitem", {
        name: "Direcionar atendimento",
      });
      await expect(direct).toBeDisabled();
      await expect(direct).toHaveAccessibleDescription(
        "O sistema de origem não direciona um contrato com pendência",
      );
      const release = menu.getByRole("menuitem", {
        name: "Devolver para a fila",
      });
      await expect(release).toBeDisabled();
      await expect(release).toHaveAccessibleDescription(
        "Só um contrato em conferência volta para a fila",
      );
      await page.keyboard.press("Escape");
      expect(source.state.writes).toHaveLength(writes);
    });

    await test.step("Passes a contract in review on to another attendant, after confirming it is taken from who has it", async () => {
      await page.goto("/contratos?status=in_review");
      await expect(
        page.getByRole("heading", { name: /^Em conferência/ }),
      ).toBeVisible();

      const menu = await openMenu(page, "QD 01 LT 04");
      const direct = menu.getByRole("menuitem", {
        name: "Direcionar atendimento",
      });
      await expect(direct).toHaveAccessibleDescription(
        "Está com Rafael Conferente: passa para outro assistente",
      );
      await direct.click();
      const dialog = page.getByRole("dialog", {
        name: "Direcionar QD 01 LT 04?",
      });
      // Who has it is not among who may receive it
      const whom = dialog.getByLabel("Para quem");
      await expect(whom.getByRole("option")).toHaveText([
        "Paula Conferente · online",
        "Silvio Conferente",
      ]);
      await whom.selectOption({ label: "Paula Conferente · online" });

      // Nothing goes without the second confirmation
      const confirm = dialog.getByRole("button", { name: "Direcionar" });
      await expect(confirm).toBeDisabled();
      await dialog.getByLabel("Tirar o contrato de Rafael Conferente").check();
      await confirm.click();

      await expect(
        page.getByText("QD 01 LT 04 foi direcionado a Paula Conferente."),
      ).toBeVisible();
      expect(source.state.writes.at(-1)).toEqual({
        kind: "assign",
        sale: 4,
        take: true,
        user: 501,
      });
    });

    await test.step("Gives another contract in review back to the queue", async () => {
      const menu = await openMenu(page, "QD 01 LT 07");
      const release = menu.getByRole("menuitem", {
        name: "Devolver para a fila",
      });
      await expect(release).toHaveAccessibleDescription(
        "Está com Rafael Conferente: volta para Aguardando conferência",
      );
      await release.click();
      const dialog = page.getByRole("dialog", {
        name: "Devolver QD 01 LT 07 para a fila?",
      });
      await dialog.getByLabel("Tirar o contrato de Rafael Conferente").check();
      await dialog
        .getByRole("button", { name: "Devolver para a fila" })
        .click();

      await expect(
        page.getByText(
          "QD 01 LT 07 voltou para a fila: Aguardando conferência, sem atendente.",
        ),
      ).toBeVisible();
      expect(source.state.writes.at(-1)).toEqual({ kind: "release", sale: 7 });
      // It left the list of the ones in review
      await expect(
        page.getByRole("button", { name: "Ações: QD 01 LT 07" }),
      ).toBeHidden();
    });

    await test.step("Sees the menu closed, with the reason, when the worker has the menu's switch off, and the window of Distribuir as before", async () => {
      // The writes on and the menu's own switch off, as a worker that only hands out and attends
      await orchestrator.stopWorker(worker);
      worker = await orchestrator.startWorker({
        env: { SOURCE_WRITES: "on", SOURCE_CITIES: "10,20" },
      });
      const writes = source.state.writes.length;

      const menu = await openMenu(page, "QD 01 LT 04");
      for (const name of [
        "Direcionar atendimento",
        "Devolver para a fila",
        "Aprovar",
        "Aprovar com pendência",
      ]) {
        const item = menu.getByRole("menuitem", { name, exact: true });
        await expect(item).toHaveAccessibleDescription(
          "As ações do menu estão desligadas no worker",
        );
        await expect(item).toBeDisabled();
      }
      // Nothing in the menu can be clicked
      for (const item of await menu.getByRole("menuitem").all()) {
        await expect(item).toBeDisabled();
      }
      await page.keyboard.press("Escape");
      expect(source.state.writes).toHaveLength(writes);

      await page.goto("/contratos?status=awaiting");
      await expect(
        page.getByRole("heading", { name: /^Aguardando conferência/ }),
      ).toBeVisible();
      await page.getByRole("button", { name: "Distribuir" }).click();
      const dialog = page.getByRole("dialog", {
        name: /^Distribuir os contratos/,
      });
      await expect(dialog).toContainText("aguardando conferência", {
        timeout: 30_000,
      });
      await expect(
        dialog.getByRole("checkbox", { name: /Paula Conferente/ }),
      ).toBeEnabled();
      await dialog.getByRole("button", { name: "Cancelar" }).click();
      await expect(dialog).toBeHidden();
    });
  });
});
