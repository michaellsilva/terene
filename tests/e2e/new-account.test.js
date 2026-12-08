import { expect, test } from "@playwright/test";
import person from "#tests/e2e/person.js";
import orchestrator from "#tests/orchestrator.js";

test.beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
  await orchestrator.deleteAllEmails();
});

test.describe("A new person", () => {
  test("Signs up, activates the account from the email and logs in", async ({
    page,
  }) => {
    const newPerson = {
      username: "nova.pessoa",
      email: "nova.pessoa@example.com",
      password: "senha-da-nova-1",
    };

    await test.step("Opens the app and lands on the login", async () => {
      await page.goto("/");

      await expect(page).toHaveURL("/login?next=%2F");
      await expect(page.getByRole("heading", { name: "Entrar" })).toBeVisible();
    });

    await test.step("Creates the account", async () => {
      await page.getByRole("link", { name: "Criar conta" }).click();
      await expect(
        page.getByRole("heading", { name: "Criar conta" }),
      ).toBeVisible();
      await page.getByLabel("Nome de usuário").fill(newPerson.username);
      await page.getByLabel("Email").fill(newPerson.email);
      await page.getByLabel("Senha").fill(newPerson.password);
      await page.getByRole("button", { name: "Criar conta" }).click();

      await expect(
        page.getByRole("heading", { name: "Confira seu email" }),
      ).toBeVisible();
      await expect(
        page.getByText(`Enviamos um link de ativação para ${newPerson.email}.`),
      ).toBeVisible();
    });

    await test.step("Tries to log in before activating, and gets a new link", async () => {
      await page.getByRole("link", { name: "Ir para o login" }).click();
      await person.logIn(page, newPerson);

      await expect(
        page.getByText(
          "Sua conta ainda não foi ativada. Enviamos um novo link de ativação para o seu email.",
        ),
      ).toBeVisible();
    });

    await test.step("Opens the link of the email and activates the account", async () => {
      await person.openLinkInEmail(page, {
        to: newPerson.email,
        subject: "Ative sua conta no Terene",
      });
      await expect(
        page.getByRole("heading", { name: "Ativar conta" }),
      ).toBeVisible();

      await page.getByLabel("Senha").fill(newPerson.password);
      await page.getByRole("button", { name: "Ativar conta" }).click();

      await expect(
        page.getByText(
          "Conta ativada. Agora é só entrar com seu email e senha.",
        ),
      ).toBeVisible();
    });

    await test.step("Logs in, and sees that no city was given to the account yet", async () => {
      await page.getByRole("link", { name: "Ir para o login" }).click();
      await person.logIn(page, newPerson);

      await expect(page).toHaveURL("/");
      await expect(page.getByText("Conectado como nova.pessoa")).toBeVisible();
      await expect(
        page.getByText(
          "Sua conta ainda não vê nenhuma cidade. Peça a um administrador para liberar as cidades que você confere.",
        ),
      ).toBeVisible();
      // Reading the source system again is for whoever an administrator lets search
      await expect(page.getByRole("button", { name: "Ler agora" })).toHaveCount(
        0,
      );
    });

    await test.step("Logs out", async () => {
      await page.getByRole("button", { name: "Sair" }).click();

      await expect(page).toHaveURL("/login");
      await page.goto("/");
      await expect(page).toHaveURL("/login?next=%2F");
    });
  });

  test("Forgets the password and picks a new one from the email", async ({
    page,
  }) => {
    const forgetful = {
      email: "esquecida@example.com",
      password: "senha-antiga-1",
    };
    const newPassword = "senha-nova-da-esquecida";
    await orchestrator.createAuthenticatedUser({
      username: "esquecida",
      ...forgetful,
    });

    await test.step("Asks for a link on the login", async () => {
      await page.goto("/login");
      await page.getByRole("link", { name: "Esqueci a senha" }).click();
      await expect(
        page.getByRole("heading", { name: "Esqueci a senha" }),
      ).toBeVisible();
      await page.getByLabel("Email").fill(forgetful.email);
      await page.getByRole("button", { name: "Enviar link" }).click();

      await expect(
        page.getByText(`Se houver uma conta com ${forgetful.email}`),
      ).toBeVisible();
    });

    await test.step("Opens the link of the email and picks a new password", async () => {
      await person.openLinkInEmail(page, {
        to: forgetful.email,
        subject: "Troque a senha do Terene",
      });
      await expect(
        page.getByRole("heading", { name: "Trocar senha" }),
      ).toBeVisible();
      await page.getByLabel("Senha nova").fill(newPassword);
      await page.getByRole("button", { name: "Trocar senha" }).click();

      await expect(
        page.getByText(
          "Senha trocada. Entre com a senha nova; as sessões abertas com a antiga foram encerradas.",
        ),
      ).toBeVisible();
    });

    await test.step("The old password no longer works, the new one does", async () => {
      await page.getByRole("link", { name: "Ir para o login" }).click();
      await person.logIn(page, forgetful);

      await expect(
        page.getByText("Email ou senha não conferem."),
      ).toBeVisible();

      await person.logIn(page, { ...forgetful, password: newPassword });

      await expect(page).toHaveURL("/");
      await expect(page.getByText("Conectado como esquecida")).toBeVisible();
    });
  });

  test("Opens a link someone shared before logging in, and gets back to it", async ({
    page,
  }) => {
    const colleague = {
      email: "colega@example.com",
      password: "senha-da-colega-1",
    };
    await orchestrator.createAuthenticatedUser({
      username: "colega",
      ...colleague,
    });

    await page.goto("/contratos?status=pending");
    await expect(page).toHaveURL("/login?next=%2Fcontratos%3Fstatus%3Dpending");

    await person.logIn(page, colleague);

    await expect(page).toHaveURL("/contratos?status=pending");
    await expect(
      page.getByText(
        "Nenhuma leitura concluída ainda. A leitura roda toda madrugada.",
      ),
    ).toBeVisible();
  });
});
