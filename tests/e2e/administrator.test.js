import { expect, test } from "@playwright/test";
import authorization from "#models/authorization.js";
import person from "#tests/e2e/person.js";
import orchestrator from "#tests/orchestrator.js";
import seed from "#tests/seed.js";

const BETA = { code: "20", name: "Cidade Beta" };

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
  await seed.insertDoneReading({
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
  await orchestrator.createAuthenticatedUser({
    username: "administradora",
    ...administrator,
    features: authorization.features.privileged,
  });
  // A new account starts with no city
  await orchestrator.createAuthenticatedUser({
    username: "nova.conferente",
    ...colleague,
    cities: [],
  });
});

test.describe("An administrator", () => {
  test("Gives a new colleague a city, then lets them search", async ({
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

    await test.step("The colleague may not open the users page", async () => {
      await expect(
        colleaguePage.getByRole("link", { name: "Usuários" }),
      ).toHaveCount(0);

      await colleaguePage.goto("/usuarios");

      await expect(
        colleaguePage.getByText(
          "Sua conta não tem permissão para ver esta tela. Peça a um administrador.",
        ),
      ).toBeVisible();
    });

    await adminContext.close();
  });
});
