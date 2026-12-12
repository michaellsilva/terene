import database from "#infra/database.js";
import orchestrator from "#tests/orchestrator.js";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

async function patch(token, body, options = {}) {
  return fetch(`${orchestrator.origin}/api/v1/password-resets/${token}`, {
    ...options,
    method: "PATCH",
    headers: { "content-type": "application/json", ...options.headers },
    body: JSON.stringify(body),
  });
}

async function login(email, password, address) {
  return fetch(`${orchestrator.origin}/api/v1/sessions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-forwarded-for": address,
    },
    body: JSON.stringify({ email, password }),
  });
}

async function createActivatedUser(email) {
  return orchestrator.activateUser(
    await orchestrator.createUser({ email, password: "senha-antiga-1" }),
  );
}

const linkNotValid = {
  name: "NotFoundError",
  message:
    "Este link de troca de senha não vale mais: ele já foi usado, expirou ou a senha já foi trocada.",
  action: "Peça um novo link em Esqueci a senha.",
  status_code: 404,
};

describe("PATCH /api/v1/password-resets/[token]", () => {
  describe("Anonymous user", () => {
    describe("With a valid link", () => {
      test("Sets the new password, ends every session and works once", async () => {
        const created = await createActivatedUser("troca@example.com");
        const { cookie } = await orchestrator.createSession(created);
        const token =
          await orchestrator.requestPasswordReset("troca@example.com");

        const response = await patch(token, { password: "senha-nova-123" });
        expect(response.status).toBe(200);

        // Neither the token nor the account in the answer
        const responseBody = await response.json();

        expect(responseBody).toEqual({
          used_at: expect.any(String),
          expires_at: expect.any(String),
          created_at: expect.any(String),
          updated_at: expect.any(String),
        });

        const oldSession = await fetch(`${orchestrator.origin}/api/v1/user`, {
          headers: { cookie },
        });
        expect(oldSession.status).toBe(401);

        const oldPassword = await login(
          "troca@example.com",
          "senha-antiga-1",
          "203.0.113.100",
        );
        expect(oldPassword.status).toBe(401);

        const newPassword = await login(
          "troca@example.com",
          "senha-nova-123",
          "203.0.113.100",
        );
        expect(newPassword.status).toBe(201);

        const again = await patch(token, { password: "outra-senha-456" });
        expect(again.status).toBe(404);
        expect(await again.json()).toEqual(linkNotValid);
      });

      test("A password too short is refused and leaves the link as it was", async () => {
        await createActivatedUser("curta@example.com");
        const token =
          await orchestrator.requestPasswordReset("curta@example.com");

        const short = await patch(token, { password: "curta" });
        expect(short.status).toBe(400);
        expect(await short.json()).toEqual({
          name: "ValidationError",
          message: "A senha precisa ter de 8 a 128 caracteres.",
          action: "Escolha outra senha.",
          status_code: 400,
        });

        const valid = await patch(token, { password: "agora-sim-123" });
        expect(valid.status).toBe(200);
      });

      test("Using one link makes the other links of the account stop working", async () => {
        await createActivatedUser("dois.links@example.com");
        const first = await orchestrator.requestPasswordReset(
          "dois.links@example.com",
        );
        const second = await orchestrator.requestPasswordReset(
          "dois.links@example.com",
        );
        expect(second).not.toBe(first);

        const used = await patch(second, { password: "senha-nova-123" });
        expect(used.status).toBe(200);

        const older = await patch(first, { password: "senha-nova-456" });
        expect(older.status).toBe(404);
      });

      test("Lets in an email blocked by failed logins", async () => {
        await createActivatedUser("bloqueado.login@example.com");

        for (let attempt = 1; attempt <= 5; attempt++) {
          const response = await login(
            "bloqueado.login@example.com",
            `chute-${attempt}`,
            "203.0.113.110",
          );
          expect(response.status).toBe(401);
        }

        const blocked = await login(
          "bloqueado.login@example.com",
          "senha-antiga-1",
          "203.0.113.110",
        );
        expect(blocked.status).toBe(429);

        const token = await orchestrator.requestPasswordReset(
          "bloqueado.login@example.com",
        );
        const reset = await patch(token, { password: "senha-nova-123" });
        expect(reset.status).toBe(200);

        const after = await login(
          "bloqueado.login@example.com",
          "senha-nova-123",
          "203.0.113.110",
        );
        expect(after.status).toBe(201);
      });
    });

    describe("With a link that does not work", () => {
      test("Expired", async () => {
        const created = await createActivatedUser("expirado@example.com");
        const token = await orchestrator.requestPasswordReset(
          "expirado@example.com",
        );
        await database.query({
          text: "UPDATE password_reset_tokens SET expires_at = now() - interval '1 second' WHERE user_id = $1;",
          values: [created.id],
        });

        const response = await patch(token, { password: "senha-nova-123" });
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual(linkNotValid);

        const stillOld = await login(
          "expirado@example.com",
          "senha-antiga-1",
          "203.0.113.120",
        );
        expect(stillOld.status).toBe(201);
      });

      test("Never existed", async () => {
        for (const token of ["a".repeat(64), "nao-e-um-token"]) {
          const response = await patch(token, { password: "senha-nova-123" });
          expect(response.status).toBe(404);
          expect(await response.json()).toEqual(linkNotValid);
        }
      });
    });
  });

  describe("Default user", () => {
    test("May use a link too, even of another account", async () => {
      await createActivatedUser("outro.navegador@example.com");
      const token = await orchestrator.requestPasswordReset(
        "outro.navegador@example.com",
      );

      const response = await patch(
        token,
        { password: "senha-nova-123" },
        await orchestrator.asOperator(),
      );
      expect(response.status).toBe(200);
    });
  });
});
