import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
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
  correctionRequest,
  robotState,
} = fakeSource;

const OTHER_BROKER = { name: "Corretora Exemplo" };

// What the source system has: approved contracts at each point of the signing, two with a pendência in
// their chat, one in review and one of another development waiting for the review
const CONTRACTS = [
  sourceContract(1),
  sourceContract(2, {
    broker: OTHER_BROKER,
    review: { status: STATUS.approved, since: "2026-12-05T11:25:34" },
  }),
  sourceContract(3),
  sourceContract(4, {
    broker: OTHER_BROKER,
    review: { status: STATUS.pending },
  }),
  sourceContract(5, { review: { status: STATUS.pending } }),
  sourceContract(6, { review: { status: STATUS.inReview } }),
  sourceContract(7, {
    development: { id: 2, name: "Jardim Beta" },
    review: null,
  }),
];

const operator = {
  email: "operadora@example.com",
  password: "senha-da-operadora",
};

let source;
let worker;

test.beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
  await orchestrator.createAuthenticatedUser({
    username: "operadora",
    ...operator,
    features: authorization.features.search,
  });

  source = await fakeSource.start();
  source.setContracts(CONTRACTS);
  source.setChat(4, [
    robotState(401, "2026-12-02T09:00:05.000", {
      missing: ["Comprovante de endereço"],
    }),
  ]);
  source.setChat(5, [
    correctionRequest(501, "2026-12-02T10:00:00.000", {
      field: "Endereço › CEP",
      note: "CEP DIFERENTE DO COMPROVANTE",
    }),
  ]);
  source.setProposals([
    sourceProposal(1, [[101, REQUEST.open]]),
    sourceProposal(2, [[102, REQUEST.open]]),
    sourceProposal(3, [[103, REQUEST.open]]),
  ]);
  // Approved and never sent to the ERP; the others are there
  source.setIntegrations(2, []);
  source.setSignatures(
    101,
    signersOf({ broker: SIGNATURE.signed, buyer: SIGNATURE.signed }),
  );
  source.setSignatures(
    102,
    signersOf({ broker: SIGNATURE.signed, buyer: SIGNATURE.waiting }),
  );
  source.setSignatures(
    103,
    signersOf({ broker: SIGNATURE.waiting, buyer: SIGNATURE.waiting }),
  );

  worker = await orchestrator.startWorker();
});

test.afterAll(async () => {
  await orchestrator.stopWorker(worker);
  await source.close();
});

test.describe("An operator who may search", () => {
  test("Reads the source system, works the contracts and opens the reports", async ({
    page,
  }) => {
    await test.step("Logs in and finds no reading yet", async () => {
      await page.goto("/");
      await person.logIn(page, operator);

      await expect(page).toHaveURL("/");
      await expect(
        page.getByText(
          "Nenhuma leitura ainda. Clique em Ler agora para fazer a primeira.",
        ),
      ).toBeVisible();
    });

    await test.step("Clicks Ler agora and waits for the summary", async () => {
      await page.getByRole("button", { name: "Ler agora" }).click();

      await expect(page.getByRole("button", { name: "Lendo…" })).toBeVisible();

      const alfa = page.getByRole("article").filter({
        has: page.getByRole("heading", { name: "Residencial Alfa" }),
      });
      await expect(alfa).toContainText("6 contratos");
      await expect(
        alfa.getByRole("row", { name: /^Com pendência/ }),
      ).toContainText("2");
      await expect(
        page.getByRole("heading", { name: "Jardim Beta" }),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Ler agora" }),
      ).toBeEnabled();
    });

    await test.step("Opens the contracts with a pendência and reads what is open in each chat", async () => {
      await page
        .getByRole("article")
        .filter({
          has: page.getByRole("heading", { name: "Residencial Alfa" }),
        })
        .getByRole("link", { name: "Com pendência", exact: true })
        .click();

      await expect(page).toHaveURL(/\/contratos\?.*status=pending/);
      await expect(
        page.getByRole("heading", { level: 1, name: "Contratos" }),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Empreendimento: Residencial Alfa" }),
      ).toBeVisible();

      const rows = contractsOf(page);
      await expect(rows).toHaveCount(2);
      // The chats are read right after the list; the screen fills them in by itself
      await expect(rows.filter({ hasText: OTHER_BROKER.name })).toContainText(
        "Falta: comprovante de endereço",
      );
      await expect(rows.filter({ hasText: "Corretor Teste" })).toContainText(
        "CEP diferente do comprovante",
      );
    });

    await test.step("Searches the list for a broker", async () => {
      await page.getByLabel("Buscar na lista").fill("exemplo");

      const rows = contractsOf(page);
      await expect(rows).toHaveCount(1);
      await expect(rows).toContainText(OTHER_BROKER.name);
      await expect(
        page.getByRole("rowheader", { name: "1 de 2 contratos" }),
      ).toBeVisible();
      // The address keeps the search, so a reload or a shared link finds the same
      await expect(page).toHaveURL(/busca=exemplo/);

      await person.expectToFitPhone(page);
    });

    await test.step("On a phone, finds the button of a contract in its card and the other parts behind the menu", async () => {
      await person.onPhone(page, async () => {
        const refresh = page.getByRole("button", {
          name: "Atualizar QD 01 LT 04",
        });
        await expect(refresh).toBeInViewport({ ratio: 1 });

        const parts = page.getByRole("navigation", { name: "Principal" });
        await expect(parts).toBeHidden();
        await page.getByRole("button", { name: "Menu" }).click();
        await expect(
          parts.getByRole("link", { name: "Relatórios" }),
        ).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(parts).toBeHidden();
      });
    });

    await test.step("Switches to the approved contracts right after clearing the search, and checks their signatures", async () => {
      // The list comes after the moment the search box waits to change the address: the box must not
      // take the person back
      await page.route(
        /\/contratos\.json\?.*status=approved(&|$)/,
        async (route) => {
          await sleep(1_000);
          await route.continue();
        },
        { times: 1 },
      );
      await page.getByLabel("Buscar na lista").clear();
      // Each chip reads its label and its count
      await page
        .getByRole("navigation", { name: "Status" })
        .getByRole("link", { name: /^Aprovado \d+$/ })
        .click();

      await expect(page).toHaveURL(/status=approved(&|$)/);
      await expect(page).not.toHaveURL(/busca=/);
      await expect(
        page.getByText(/assinaturas ainda não verificadas$/),
      ).toBeVisible();

      await page.getByRole("button", { name: "Verificar assinaturas" }).click();

      await expect(
        page.getByText(/^Posição de .+ · assinaturas de \d\d\/\d\d às /),
      ).toBeVisible();
      const filters = page.getByRole("navigation", { name: "Assinatura" });
      for (const chip of [
        "Falta o corretor 1",
        "Falta o comprador 2",
        "Só falta a empresa 1",
      ]) {
        await expect(filters.getByRole("link", { name: chip })).toBeVisible();
      }

      await filters.getByRole("link", { name: /^Falta o corretor/ }).click();

      const rows = contractsOf(page);
      await expect(rows).toHaveCount(1);
      await expect(rows).toContainText("Falta corretor e comprador");
    });

    await test.step("Reads one contract again after it changed in the source system", async () => {
      source.setContracts(
        CONTRACTS.map((contract) =>
          contract.id === 3
            ? { ...contract, review: { status: STATUS.pending } }
            : contract,
        ),
      );

      await page.getByRole("button", { name: "Atualizar QD 01 LT 03" }).click();

      await expect(
        page.getByText("QD 01 LT 03 passou de Aprovado para Com pendência."),
      ).toBeVisible();
      // It is no longer approved, so it leaves this list
      await expect(
        page.getByText("Nenhum contrato neste filtro."),
      ).toBeVisible();
    });

    await test.step("Chooses another development from the list, which keeps the status", async () => {
      const development = page.getByRole("button", { name: /^Empreendimento/ });
      const choices = page.getByRole("navigation", { name: "Empreendimento" });
      await expect(choices).toBeHidden();
      await development.click();
      await choices.getByRole("link", { name: "Jardim Beta 1" }).click();

      await expect(page).toHaveURL(/empreendimento=Jardim\+Beta/);
      await expect(page).toHaveURL(/status=approved(&|$)/);
      await expect(development).toHaveAccessibleName(
        "Empreendimento: Jardim Beta",
      );
      await expect(choices).toBeHidden();

      // Back to all of them, so the reports open on every development
      await development.click();
      await choices.getByRole("link", { name: /^Todos/ }).click();
      await expect(development).toHaveAccessibleName(
        "Empreendimento: Todos os empreendimentos",
      );
    });

    await test.step("Reads only the review queue again and sees who came in and who left", async () => {
      const status = page.getByRole("navigation", { name: "Status" });
      await status.getByRole("link", { name: /^Em conferência/ }).click();
      await expect(contractsOf(page)).toHaveCount(1);
      await expect(contractsOf(page)).toContainText("QD 01 LT 06");
      // Contract 6 got a pendência, and a reviewer took contract 7
      source.setContracts(
        CONTRACTS.map((contract) =>
          contract.id === 6
            ? { ...contract, review: { status: STATUS.pending } }
            : contract.id === 7
              ? { ...contract, review: { status: STATUS.inReview } }
              : contract,
        ),
      );

      await page.getByRole("button", { name: "Atualizar fila" }).click();

      await expect(
        page.getByText(/^Posição de .+ · fila de \d\d\/\d\d às /),
      ).toBeVisible();
      await expect(contractsOf(page)).toHaveCount(1);
      await expect(contractsOf(page)).toContainText("QD 01 LT 07");
      await expect(contractsOf(page)).toContainText(/\d+ dias/);
      await expect(
        page.getByRole("button", { name: "Atualizar fila" }),
      ).toBeEnabled();
      await person.expectToFitPhone(page);

      // Going to another list while the queue is read: the end of it does not bring the person back
      let answerSearch;
      source.state.onSearch = () =>
        new Promise((resolve) => {
          answerSearch = resolve;
        });
      await page.getByRole("button", { name: "Atualizar fila" }).click();
      await expect(
        page.getByText(/^Atualizando a fila de conferência/),
      ).toBeVisible();
      await status.getByRole("link", { name: /^Aprovado \d+$/ }).click();
      await expect(page).toHaveURL(/status=approved(&|$)/);
      await expect(
        page.getByRole("button", { name: "Atualizar fila" }),
      ).toBeHidden();
      // What loads again is the list the person is in
      const reloaded = page.waitForResponse(
        /\/contratos\.json\?.*status=approved(&|$)/,
      );
      source.state.onSearch = null;
      answerSearch();
      await reloaded;
      await expect(page).toHaveURL(/status=approved(&|$)/);
    });

    await test.step("Opens the reports and downloads the summary's image", async () => {
      // The bar on top stays there at the end of a long page
      await page.mouse.wheel(0, 5_000);
      await page
        .getByRole("navigation", { name: "Principal" })
        .getByRole("link", { name: "Relatórios" })
        .click();

      await expect(
        page.getByRole("heading", { name: "Relatórios" }),
      ).toBeVisible();
      await expect(
        page.getByRole("link", { name: "Resumo", exact: true }),
      ).toHaveAttribute("aria-current", "page");
      await person.expectToFitPhone(page);

      const downloading = page.waitForEvent("download");
      await page.getByRole("link", { name: "Baixar imagem" }).click();
      const download = await downloading;

      expect(download.suggestedFilename()).toMatch(/\.png$/);
      const image = await readFile(await download.path());
      // The PNG signature
      expect(image.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    });

    await test.step("Chooses a development in the summary, which goes along to the other reports", async () => {
      const development = page.getByRole("button", { name: /^Empreendimento/ });
      const choices = page.getByRole("navigation", { name: "Empreendimento" });
      const signatures = page
        .getByRole("navigation", { name: "Relatórios" })
        .getByRole("link", { name: "Aprovados sem assinatura" });
      await development.click();
      await choices.getByRole("link", { name: "Jardim Beta 1" }).click();

      await expect(page.getByText(/^Jardim Beta · todos/)).toBeVisible();
      await expect(development).toHaveAccessibleName(
        "Empreendimento: Jardim Beta",
      );
      await expect(choices).toBeHidden();
      await expect(signatures).toHaveAttribute(
        "href",
        "/relatorios/assinaturas?cidade=Cidade+Alfa&empreendimento=Jardim+Beta",
      );

      // Back to all of them, with the keyboard
      await development.press("Enter");
      await choices.getByRole("link", { name: /^Todos/ }).press("Enter");
      await expect(development).toHaveAccessibleName(
        "Empreendimento: Todos os empreendimentos",
      );
    });

    await test.step("Opens the pendências by broker and the contracts of one of them", async () => {
      await page
        .getByRole("navigation", { name: "Relatórios" })
        .getByRole("link", { name: "Pendências por corretor" })
        .click();

      // The city chosen in the contracts came along
      await expect(page).toHaveURL(
        /\/relatorios\/pendencias\?cidade=Cidade\+Alfa$/,
      );
      await expect(
        page.getByRole("link", { name: "Pendências por corretor" }),
      ).toHaveAttribute("aria-current", "page");

      // Each broker opens like a drawer, with their contracts inside
      const broker = page
        .getByRole("group")
        .filter({ hasText: OTHER_BROKER.name });
      const contract = broker
        .getByRole("row")
        .filter({ hasText: "QD 01 LT 04" });
      await expect(contract).toBeHidden();

      await broker.getByText(OTHER_BROKER.name).click();

      await expect(contract).toContainText("Falta: comprovante de endereço");
    });

    await test.step("Prints each broker on a sheet of their own", async () => {
      // As "Baixar PDF" prints it: the overview, then Corretor Teste and Corretora Exemplo
      expect(await sheetsOf(page)).toBe(3);

      // On paper the title is the report's, without the tabs, and the open drawer gives way to the
      // sheet, which says whose contracts these are
      await page.emulateMedia({ media: "print" });
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(
        "Pendências por corretor",
        { useInnerText: true },
      );
      await expect(
        page.getByRole("navigation", { name: "Relatórios" }),
      ).toBeHidden();
      await expect(
        page
          .getByRole("group")
          .filter({ hasText: OTHER_BROKER.name })
          .getByRole("row")
          .filter({ hasText: "QD 01 LT 04" }),
      ).toBeHidden();
      const sheet = page
        .locator("thead")
        .filter({ hasText: OTHER_BROKER.name });
      await expect(sheet).toBeVisible();
      await expect(sheet).toContainText("1 contrato");
      await page.emulateMedia({ media: null });
    });

    await test.step("Prints only one broker's sheet", async () => {
      // The print dialog is the browser's, out of the page's reach: the bot keeps the name the PDF would
      // get and prints the page as the dialog does
      const title = await page.title();
      await page.evaluate(() => {
        window.print = () => {
          window.printedAs = document.title;
        };
      });

      await page
        .getByRole("group")
        .filter({ hasText: OTHER_BROKER.name })
        .getByRole("button", { name: "Baixar PDF do corretor" })
        .click();

      expect(await page.evaluate(() => window.printedAs)).toMatch(
        new RegExp(`^Pendências por corretor · ${OTHER_BROKER.name} · `),
      );
      expect(await sheetsOf(page)).toBe(1);

      // Once printed, the page goes back to its title, and "Baixar PDF" prints every sheet again
      await expect(page).toHaveTitle(title);
      expect(await sheetsOf(page)).toBe(3);
    });

    await test.step("Opens the approved contracts without a signature", async () => {
      await page
        .getByRole("navigation", { name: "Relatórios" })
        .getByRole("link", { name: "Aprovados sem assinatura" })
        .click();

      await expect(page).toHaveURL(
        /\/relatorios\/assinaturas\?cidade=Cidade\+Alfa$/,
      );
      await expect(
        page.getByRole("link", { name: "Aprovados sem assinatura" }),
      ).toHaveAttribute("aria-current", "page");
      // The broker of the contract the buyer has not signed; the other one has both signatures
      await expect(
        page.getByRole("group").filter({ hasText: OTHER_BROKER.name }),
      ).toBeVisible();
      await expect(
        page.getByRole("group").filter({ hasText: "Corretor Teste" }),
      ).toHaveCount(0);
    });

    await test.step("Prints only one broker's sheet of the approved contracts without a signature", async () => {
      // As "Baixar PDF" prints it: the overview, then Corretora Exemplo
      expect(await sheetsOf(page)).toBe(2);
      await page.evaluate(() => {
        window.print = () => {
          window.printedAs = document.title;
        };
      });

      const broker = page
        .getByRole("group")
        .filter({ hasText: OTHER_BROKER.name });
      await broker.getByText(OTHER_BROKER.name).click();
      await broker
        .getByRole("button", { name: "Baixar PDF do corretor" })
        .click();

      expect(await page.evaluate(() => window.printedAs)).toMatch(
        new RegExp(`^Aprovados sem assinatura · ${OTHER_BROKER.name} · `),
      );
      expect(await sheetsOf(page)).toBe(1);
    });

    await test.step("Opens the approved day by day and the contract that is not in the ERP", async () => {
      await page
        .getByRole("navigation", { name: "Relatórios" })
        .getByRole("link", { name: "Aprovados por dia" })
        .click();

      await expect(page).toHaveURL(
        /\/relatorios\/aprovados\?cidade=Cidade\+Alfa$/,
      );
      await expect(
        page.getByRole("link", { name: "Aprovados por dia" }),
      ).toHaveAttribute("aria-current", "page");

      const missing = page
        .getByRole("region", { name: "Aprovados sem integração" })
        .locator("tbody")
        .getByRole("row");
      await expect(missing).toHaveCount(1);
      await expect(missing).toContainText("QD 01 LT 02");
      await expect(missing).toContainText("05/12 às 11h25");
      await person.expectToFitPhone(page);
    });

    await test.step("Finds the same contract in the list, by the filter of the integration", async () => {
      await page
        .getByRole("navigation", { name: "Principal" })
        .getByRole("link", { name: "Contratos" })
        .click();
      await page
        .getByRole("navigation", { name: "Integração" })
        .getByRole("link", { name: /^Sem integração/ })
        .click();

      await expect(page).toHaveURL(/integracao=missing/);
      await expect(contractsOf(page)).toHaveCount(1);
      await expect(contractsOf(page)).toContainText("Sem integração");
      await person.expectToFitPhone(page);
    });

    await test.step("Sees on the status page that the worker is up, and the latest runs", async () => {
      await page.getByRole("link", { name: "Status" }).click();

      await expect(page.getByText("Ligado", { exact: true })).toBeVisible();
      await expect(page.getByText("Concluída").first()).toBeVisible();
    });

    await test.step("Logs out", async () => {
      await page.getByRole("button", { name: "Sair" }).click();

      await expect(page).toHaveURL("/login");
    });
  });
});

// The rows of the list of contracts, without the ones that name each development
function contractsOf(page) {
  return page
    .locator("tbody")
    .getByRole("row")
    .filter({ has: page.getByRole("cell") });
}

// The sheets of the PDF the browser prints from the page: one page object each
async function sheetsOf(page) {
  const pdf = await page.pdf({ preferCSSPageSize: true });
  return pdf.toString("latin1").match(/\/Type\s*\/Page\b/g).length;
}
