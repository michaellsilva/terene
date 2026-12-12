import database from "#infra/database.js";
import orchestrator from "#tests/orchestrator.js";

const ACTIVATION_LINK = new RegExp(
  `^${RegExp.escape(orchestrator.origin)}/cadastro/ativar/[0-9a-f-]{36}$`,
  "m",
);

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

beforeEach(async () => {
  await orchestrator.deleteAllEmails();
});

async function post(body, options = {}) {
  return fetch(`${orchestrator.origin}/api/v1/users`, {
    ...options,
    method: "POST",
    headers: { "content-type": "application/json", ...options.headers },
    body: JSON.stringify(body),
  });
}

function invalid(message, action) {
  return { name: "ValidationError", message, action, status_code: 400 };
}

describe("POST /api/v1/users", () => {
  describe("Anonymous user", () => {
    describe("With valid data", () => {
      test("Creates the account waiting for activation and emails the link", async () => {
        const response = await post({
          username: "maria.silva",
          email: "Maria.Silva@Example.com",
          password: "senha-forte-1",
        });
        expect(response.status).toBe(201);

        const responseBody = await response.json();

        // No email and no password in the answer
        expect(responseBody).toEqual({
          id: expect.stringMatching(/^[0-9a-f-]{36}$/),
          username: "maria.silva",
          features: ["read:activation_token"],
          cities: [],
          created_at: expect.any(String),
          updated_at: expect.any(String),
        });

        const stored = await database.query({
          text: "SELECT email, password FROM users WHERE id = $1;",
          values: [responseBody.id],
        });
        expect(stored.rows[0].email).toBe("maria.silva@example.com");
        expect(stored.rows[0].password).toMatch(/^scrypt\$32768\$8\$1\$/);
        expect(stored.rows[0].password).not.toContain("senha-forte-1");

        const email = await orchestrator.getLastEmail();

        expect(email).toMatchObject({
          from: "nao-responda@terene.test",
          to: ["maria.silva@example.com"],
          subject: "Ative sua conta no Terene",
        });
        expect(email.text).toContain("Olá, maria.silva!");
        expect(email.text).toMatch(ACTIVATION_LINK);
      });
    });

    describe("With invalid data", () => {
      test("A username already in use, in other letters", async () => {
        await orchestrator.createUser({ username: "joao" });

        const response = await post({
          username: "JOAO",
          email: "outro.joao@example.com",
          password: "senha-forte-1",
        });
        expect(response.status).toBe(400);

        expect(await response.json()).toEqual(
          invalid(
            "O nome de usuário informado já está em uso.",
            "Escolha outro nome de usuário.",
          ),
        );
        expect(await orchestrator.getLastEmail()).toBeNull();
      });

      test("An email already in use, in other letters", async () => {
        await orchestrator.createUser({ email: "ana@example.com" });

        const response = await post({
          username: "ana.outra",
          email: "ANA@example.com",
          password: "senha-forte-1",
        });
        expect(response.status).toBe(400);

        expect(await response.json()).toEqual(
          invalid(
            "O email informado já está em uso.",
            "Faça login com esse email ou use outro.",
          ),
        );
      });

      test("An email of a domain that is not the company's", async () => {
        const response = await post({
          username: "visitante",
          email: "visitante@example.org",
          password: "senha-forte-1",
        });
        expect(response.status).toBe(400);

        expect(await response.json()).toEqual(
          invalid(
            "Use o seu email da empresa.",
            "O endereço precisa ser do domínio da empresa.",
          ),
        );
      });

      test("An address that is not an email", async () => {
        const response = await post({
          username: "sem.email",
          email: "sem-arroba",
          password: "senha-forte-1",
        });
        expect(response.status).toBe(400);

        expect(await response.json()).toEqual(
          invalid(
            "O email informado não é válido.",
            "Confira o email e tente de novo.",
          ),
        );
      });

      test("A username with spaces or accents", async () => {
        const response = await post({
          username: "joão silva",
          email: "joao.silva@example.com",
          password: "senha-forte-1",
        });
        expect(response.status).toBe(400);

        expect(await response.json()).toEqual(
          invalid(
            "O nome de usuário precisa ter de 3 a 30 caracteres: letras sem acento, números, ponto, hífen ou sublinhado.",
            'Escolha um nome de usuário como "maria.silva".',
          ),
        );
      });

      test("A password shorter than 8 characters", async () => {
        const response = await post({
          username: "senha.curta",
          email: "senha.curta@example.com",
          password: "1234567",
        });
        expect(response.status).toBe(400);

        expect(await response.json()).toEqual(
          invalid(
            "A senha precisa ter de 8 a 128 caracteres.",
            "Escolha outra senha.",
          ),
        );
      });
    });
    // Whoever signs up with someone else's email and never activates does not keep it from its owner
    describe("With the email of an account nobody activated", () => {
      const fromElsewhere = { headers: { "x-forwarded-for": "203.0.113.60" } };

      async function createdDaysAgo(account, days) {
        await database.query({
          text: "UPDATE users SET created_at = now() - make_interval(days => $2) WHERE id = $1;",
          values: [account.id, days],
        });
      }

      test("After 7 days the email and the username are free again", async () => {
        const squatter = await orchestrator.createUser({
          username: "dono.real",
          email: "dono.real@example.com",
        });
        await createdDaysAgo(squatter, 8);

        const response = await post(
          {
            username: "dono.real",
            email: "dono.real@example.com",
            password: "senha-do-dono-1",
          },
          fromElsewhere,
        );
        expect(response.status).toBe(201);
        expect((await response.json()).id).not.toBe(squatter.id);
      });

      test("Before 7 days the email is still in use", async () => {
        const recent = await orchestrator.createUser({
          email: "recente@example.com",
        });
        await createdDaysAgo(recent, 6);

        const response = await post(
          {
            username: "recente.outro",
            email: "recente@example.com",
            password: "senha-forte-1",
          },
          fromElsewhere,
        );
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual(
          invalid(
            "O email informado já está em uso.",
            "Faça login com esse email ou use outro.",
          ),
        );
      });

      test("An activated account keeps its email however old it is", async () => {
        const active = await orchestrator.activateUser(
          await orchestrator.createUser({ email: "antiga@example.com" }),
        );
        await createdDaysAgo(active, 400);

        const response = await post(
          {
            username: "antiga.outra",
            email: "antiga@example.com",
            password: "senha-forte-1",
          },
          fromElsewhere,
        );
        expect(response.status).toBe(400);
      });
    });

    describe("Too many attempts", () => {
      function from(address) {
        return { headers: { "x-forwarded-for": address } };
      }

      test("Twenty from one address block it for an hour, sending no email, while other addresses still sign up", async () => {
        // Refused attempts count too: an email of another domain sends nothing, but tries the form
        for (let attempt = 1; attempt <= 20; attempt++) {
          const response = await post(
            {
              username: `cadastro.${attempt}`,
              email: `cadastro.${attempt}@outro-dominio.org`,
              password: "senha-forte-1",
            },
            from("203.0.113.50"),
          );
          expect(response.status).toBe(400);
        }

        const valid = {
          username: "depois.do.limite",
          email: "depois.do.limite@example.com",
          password: "senha-forte-1",
        };
        const blocked = await post(valid, from("203.0.113.50"));
        expect(blocked.status).toBe(429);

        const retryAfter = Number(blocked.headers.get("retry-after"));

        expect(retryAfter).toBeGreaterThan(59 * 60);
        expect(retryAfter).toBeLessThanOrEqual(60 * 60);
        expect(await blocked.json()).toEqual({
          name: "TooManyRequestsError",
          message: "Muitas tentativas de cadastro seguidas.",
          action: "Espere 60 minutos e tente de novo.",
          status_code: 429,
        });
        expect(await orchestrator.getLastEmail()).toBeNull();

        const elsewhere = await post(valid, from("203.0.113.51"));
        expect(elsewhere.status).toBe(201);
      });

      test("Three for one email block it for an hour, from any address", async () => {
        const first = await post(
          {
            username: "repetido.1",
            email: "repetido@example.com",
            password: "senha-forte-1",
          },
          from("203.0.113.60"),
        );
        expect(first.status).toBe(201);

        for (const [index, address] of [
          "203.0.113.61",
          "203.0.113.62",
        ].entries()) {
          const again = await post(
            {
              username: `repetido.${index + 2}`,
              email: "repetido@example.com",
              password: "senha-forte-1",
            },
            from(address),
          );
          expect(again.status).toBe(400);
        }

        const blocked = await post(
          {
            username: "repetido.4",
            email: "Repetido@Example.com",
            password: "senha-forte-1",
          },
          from("203.0.113.63"),
        );
        expect(blocked.status).toBe(429);
      });
    });
  });

  describe("Default user", () => {
    test("Is refused: an account does not create others", async () => {
      const response = await post(
        {
          username: "mais.um",
          email: "mais.um@example.com",
          password: "senha-forte-1",
        },
        await orchestrator.asOperator(),
      );
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual(
        orchestrator.forbidden("create:user"),
      );
    });
  });
});
