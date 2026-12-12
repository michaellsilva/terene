import orchestrator from "#tests/orchestrator.js";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

async function patch(username, body, cookie) {
  return fetch(`${orchestrator.origin}/api/v1/users/${username}`, {
    method: "PATCH",
    headers: { "content-type": "application/json", ...(cookie && { cookie }) },
    body: JSON.stringify(body),
  });
}

async function login(email, password) {
  return fetch(`${orchestrator.origin}/api/v1/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
}

describe("PATCH /api/v1/users/[username]", () => {
  describe("Anonymous user", () => {
    test("Is refused", async () => {
      const response = await patch("operador", { password: "nova-senha-1" });
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("update:user"),
      );
    });
  });

  describe("Default user", () => {
    describe("Changing their own account", () => {
      test("The password: the new one logs in, the old one does not", async () => {
        const { cookie } = await orchestrator.createAuthenticatedUser({
          username: "troca.senha",
          email: "troca.senha@example.com",
          password: "senha-antiga-1",
        });

        const response = await patch(
          "troca.senha",
          { password: "senha-nova-1", current_password: "senha-antiga-1" },
          cookie,
        );
        expect(response.status).toBe(200);

        const responseBody = await response.json();

        expect(responseBody).toMatchObject({
          username: "troca.senha",
          email: "troca.senha@example.com",
        });
        expect(responseBody).not.toHaveProperty("password");
        expect(
          (await login("troca.senha@example.com", "senha-nova-1")).status,
        ).toBe(201);
        expect(
          (await login("troca.senha@example.com", "senha-antiga-1")).status,
        ).toBe(401);
      });

      test("The password: the other sessions end, this one stays", async () => {
        const { user, cookie } = await orchestrator.createAuthenticatedUser({
          username: "outro.navegador",
          password: "senha-antiga-1",
        });
        const elsewhere = await orchestrator.createSession(user);

        const response = await patch(
          "outro.navegador",
          { password: "senha-nova-1", current_password: "senha-antiga-1" },
          cookie,
        );
        expect(response.status).toBe(200);

        const here = await fetch(`${orchestrator.origin}/api/v1/user`, {
          headers: { cookie },
        });
        expect(here.status).toBe(200);

        const there = await fetch(`${orchestrator.origin}/api/v1/user`, {
          headers: { cookie: elsewhere.cookie },
        });
        expect(there.status).toBe(401);
      });

      test("The username", async () => {
        const { cookie } = await orchestrator.createAuthenticatedUser({
          username: "nome.antigo",
        });

        const response = await patch(
          "nome.antigo",
          { username: "nome.novo" },
          cookie,
        );
        expect(response.status).toBe(200);
        expect((await response.json()).username).toBe("nome.novo");
      });

      test("To a username already in use", async () => {
        await orchestrator.createUser({ username: "ja.existe" });
        const { cookie } = await orchestrator.createAuthenticatedUser({
          username: "quer.trocar",
        });

        const response = await patch(
          "quer.trocar",
          { username: "Ja.Existe" },
          cookie,
        );
        expect(response.status).toBe(400);

        expect(await response.json()).toEqual({
          name: "ValidationError",
          message: "O nome de usuário informado já está em uso.",
          action: "Escolha outro nome de usuário.",
          status_code: 400,
        });
      });

      test("To an email of another domain", async () => {
        const { cookie } = await orchestrator.createAuthenticatedUser({
          username: "quer.outro",
        });

        const response = await patch(
          "quer.outro",
          {
            email: "quer.outro@example.org",
            current_password: "valid-password",
          },
          cookie,
        );
        expect(response.status).toBe(400);

        expect(await response.json()).toEqual({
          name: "ValidationError",
          message: "Use o seu email da empresa.",
          action: "O endereço precisa ser do domínio da empresa.",
          status_code: 400,
        });
      });

      test("With nothing to change", async () => {
        const { cookie } = await orchestrator.createAuthenticatedUser({
          username: "nada.muda",
        });

        const response = await patch("nada.muda", {}, cookie);
        expect(response.status).toBe(400);

        expect(await response.json()).toEqual({
          name: "ValidationError",
          message: "Nada para atualizar.",
          action: "Envie username, email ou password.",
          status_code: 400,
        });
      });
    });

    describe("Without the right current password", () => {
      const missingCurrentPassword = {
        name: "ValidationError",
        message: "Para mudar o email ou a senha, informe a senha atual.",
        action: "Envie a senha atual em current_password.",
        status_code: 400,
      };
      const wrongCurrentPassword = {
        name: "ForbiddenError",
        message: "A senha atual não confere.",
        action: "Confira a senha atual e tente de novo.",
        status_code: 403,
      };

      test("The password stays as it was without the current one", async () => {
        const { cookie } = await orchestrator.createAuthenticatedUser({
          username: "sessao.aberta",
          password: "senha-do-dono-1",
        });

        const response = await patch(
          "sessao.aberta",
          { password: "senha-do-invasor-1" },
          cookie,
        );
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual(missingCurrentPassword);

        expect(
          (await login("sessao.aberta@example.com", "senha-do-dono-1")).status,
        ).toBe(201);
      });

      test("The email stays as it was without the current password", async () => {
        const { cookie } = await orchestrator.createAuthenticatedUser({
          username: "email.fica",
        });

        const response = await patch(
          "email.fica",
          { email: "outro.email@example.com" },
          cookie,
        );
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual(missingCurrentPassword);

        const user = await fetch(`${orchestrator.origin}/api/v1/user`, {
          headers: { cookie },
        });
        expect(user.status).toBe(200);
        expect((await user.json()).email).toBe("email.fica@example.com");
      });

      test("A wrong current password changes nothing and keeps the session", async () => {
        const { cookie } = await orchestrator.createAuthenticatedUser({
          username: "senha.errada",
          password: "senha-do-dono-1",
        });

        const response = await patch(
          "senha.errada",
          { password: "senha-do-invasor-1", current_password: "chute-123" },
          cookie,
        );
        expect(response.status).toBe(403);
        expect(await response.json()).toEqual(wrongCurrentPassword);

        const here = await fetch(`${orchestrator.origin}/api/v1/user`, {
          headers: { cookie },
        });
        expect(here.status).toBe(200);
        expect(
          (await login("senha.errada@example.com", "senha-do-dono-1")).status,
        ).toBe(201);
      });

      test("Wrong current passwords count as failed logins of the email", async () => {
        const { cookie } = await orchestrator.createAuthenticatedUser({
          username: "muitos.chutes",
          password: "senha-do-dono-1",
        });

        for (let attempt = 1; attempt <= 5; attempt++) {
          const guess = await patch(
            "muitos.chutes",
            { password: "senha-nova-1", current_password: `chute-${attempt}` },
            cookie,
          );
          expect(guess.status).toBe(403);
        }

        const blocked = await patch(
          "muitos.chutes",
          { password: "senha-nova-1", current_password: "senha-do-dono-1" },
          cookie,
        );
        expect(blocked.status).toBe(429);
        expect(await blocked.json()).toEqual({
          name: "TooManyRequestsError",
          message: "Muitas tentativas de login seguidas.",
          action: "Espere 15 minutos e tente de novo.",
          status_code: 429,
        });

        expect(
          (await login("muitos.chutes@example.com", "senha-do-dono-1")).status,
        ).toBe(429);
      });
    });

    test("Someone else's account is refused", async () => {
      await orchestrator.createUser({ username: "alheio" });
      const { cookie } = await orchestrator.createAuthenticatedUser();

      const response = await patch(
        "alheio",
        { password: "invadida-123" },
        cookie,
      );
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("update:user"),
      );
    });
  });

  describe("Admin user", () => {
    test("Changes someone else's account", async () => {
      await orchestrator.createUser({ username: "esqueceu.senha" });
      const admin = await orchestrator.asAdministrator();

      const response = await patch(
        "esqueceu.senha",
        { password: "senha-provisoria-1" },
        admin.headers.cookie,
      );
      expect(response.status).toBe(200);

      // Someone else's answer leaves the email out
      const responseBody = await response.json();
      expect(responseBody.username).toBe("esqueceu.senha");
      expect(responseBody).not.toHaveProperty("email");
    });

    test("A new password for someone else ends all their sessions", async () => {
      const { cookie } = await orchestrator.createAuthenticatedUser({
        username: "perdeu.senha",
      });
      const admin = await orchestrator.asAdministrator();

      const response = await patch(
        "perdeu.senha",
        { password: "senha-provisoria-1" },
        admin.headers.cookie,
      );
      expect(response.status).toBe(200);

      const afterwards = await fetch(`${orchestrator.origin}/api/v1/user`, {
        headers: { cookie },
      });
      expect(afterwards.status).toBe(401);

      // The administrator's own session goes on
      const adminAfterwards = await fetch(
        `${orchestrator.origin}/api/v1/user`,
        admin,
      );
      expect(adminAfterwards.status).toBe(200);
    });
  });
});
