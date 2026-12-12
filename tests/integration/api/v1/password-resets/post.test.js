import database from "#infra/database.js";
import orchestrator from "#tests/orchestrator.js";

const RESET_LINK = new RegExp(
  `^${RegExp.escape(orchestrator.origin)}/recuperar-senha/([\\w-]{64})$`,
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

// The address is the one Vercel would put in x-forwarded-for
async function post(body, { address, headers } = {}) {
  return fetch(`${orchestrator.origin}/api/v1/password-resets`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(address && { "x-forwarded-for": address }),
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

async function countTokens() {
  const result = await database.query(
    "SELECT count(*)::int AS count FROM password_reset_tokens;",
  );
  return result.rows[0].count;
}

function invalid(message, action) {
  return { name: "ValidationError", message, action, status_code: 400 };
}

const tooManyRequests = {
  name: "TooManyRequestsError",
  message: "Muitos pedidos de troca de senha seguidos.",
  action: "Espere 60 minutos e tente de novo.",
  status_code: 429,
};

describe("POST /api/v1/password-resets", () => {
  describe("Anonymous user", () => {
    describe("With the email of an account", () => {
      test("Emails a link that works for an hour, keeping only the hash of its token", async () => {
        const created = await orchestrator.activateUser(
          await orchestrator.createUser({
            username: "esqueceu",
            email: "esqueceu@example.com",
          }),
        );

        const response = await post(
          { email: " Esqueceu@Example.com " },
          { address: "203.0.113.70" },
        );
        expect(response.status).toBe(201);
        expect(await response.json()).toEqual({
          email: "esqueceu@example.com",
        });

        const email = await orchestrator.getLastEmail();

        expect(email.to).toEqual(["esqueceu@example.com"]);
        expect(email.subject).toBe("Troque a senha do Terene");
        expect(email.text).toContain("Olá, esqueceu!");
        expect(email.text).toContain(
          "O link vale por 1 hora e funciona uma vez. Se você não pediu, ignore este email: sua senha continua a mesma.",
        );

        const token = email.text.match(RESET_LINK)?.[1];
        expect(token).toHaveLength(64);

        const stored = await database.query({
          text: "SELECT token_hash, used_at, expires_at, created_at FROM password_reset_tokens WHERE user_id = $1;",
          values: [created.id],
        });

        expect(stored.rows).toHaveLength(1);
        expect(stored.rows[0].token_hash).toMatch(/^[0-9a-f]{64}$/);
        expect(stored.rows[0].token_hash).not.toBe(token);
        expect(stored.rows[0].used_at).toBeNull();

        const lifetime = stored.rows[0].expires_at - stored.rows[0].created_at;
        expect(Math.round(lifetime / 1000 / 60)).toBe(60);
      });

      test("An account not activated yet gets the link too", async () => {
        await orchestrator.createUser({ email: "pendente@example.com" });

        const response = await post(
          { email: "pendente@example.com" },
          { address: "203.0.113.71" },
        );
        expect(response.status).toBe(201);

        const email = await orchestrator.getLastEmail();

        expect(email.subject).toBe("Troque a senha do Terene");
        expect(email.text).toMatch(RESET_LINK);
      });
    });

    describe("With a company email without an account", () => {
      test("Answers the same and emails that there is no account", async () => {
        const tokensBefore = await countTokens();
        const response = await post(
          { email: "sem.conta@example.com" },
          { address: "203.0.113.72" },
        );
        expect(response.status).toBe(201);
        expect(await response.json()).toEqual({
          email: "sem.conta@example.com",
        });

        const email = await orchestrator.getLastEmail();

        expect(email.to).toEqual(["sem.conta@example.com"]);
        expect(email.subject).toBe("Troca de senha no Terene");
        expect(email.text).toContain(
          "Recebemos um pedido para trocar a senha do Terene com este email, mas não há conta com ele.",
        );
        expect(email.text).toContain(
          `Para criar uma conta, acesse ${orchestrator.origin}/cadastro`,
        );
        expect(email.text).not.toMatch(RESET_LINK);

        expect(await countTokens()).toBe(tokensBefore);
      });
    });

    describe("With an email that cannot have an account", () => {
      test("Another domain: says which ones and sends nothing", async () => {
        const response = await post(
          { email: "alguem@outro-dominio.org" },
          { address: "203.0.113.73" },
        );
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual(
          invalid(
            "Use o seu email da empresa.",
            "O endereço precisa ser do domínio da empresa.",
          ),
        );
        expect(await orchestrator.getLastEmail()).toBeNull();
      });

      test("Not an email", async () => {
        const response = await post({}, { address: "203.0.113.73" });
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual(
          invalid(
            "O email informado não é válido.",
            "Confira o email e tente de novo.",
          ),
        );
      });
    });

    describe("Too many requests", () => {
      test("Three for one email block it for an hour, from any address", async () => {
        for (const address of [
          "203.0.113.80",
          "203.0.113.81",
          "203.0.113.82",
        ]) {
          const response = await post(
            { email: "insistente@example.com" },
            { address },
          );
          expect(response.status).toBe(201);
        }

        await orchestrator.deleteAllEmails();

        const blocked = await post(
          { email: "Insistente@example.com" },
          { address: "203.0.113.83" },
        );
        expect(blocked.status).toBe(429);

        const retryAfter = Number(blocked.headers.get("retry-after"));

        expect(retryAfter).toBeGreaterThan(59 * 60);
        expect(retryAfter).toBeLessThanOrEqual(60 * 60);
        expect(await blocked.json()).toEqual(tooManyRequests);
        expect(await orchestrator.getLastEmail()).toBeNull();
      });

      test("Twenty from one address block it for an hour, for any email", async () => {
        // Refused requests count too: an email of another domain sends nothing, but tries the form
        for (let attempt = 1; attempt <= 20; attempt++) {
          const response = await post(
            { email: `pedido.${attempt}@outro-dominio.org` },
            { address: "203.0.113.90" },
          );
          expect(response.status).toBe(400);
        }

        const blocked = await post(
          { email: "depois.do.limite@example.com" },
          { address: "203.0.113.90" },
        );
        expect(blocked.status).toBe(429);
        expect(await blocked.json()).toEqual(tooManyRequests);

        const elsewhere = await post(
          { email: "depois.do.limite@example.com" },
          { address: "203.0.113.91" },
        );
        expect(elsewhere.status).toBe(201);
      });
    });
  });

  describe("Default user", () => {
    test("May ask too", async () => {
      const response = await post(
        { email: "logado@example.com" },
        {
          address: "203.0.113.95",
          headers: (await orchestrator.asOperator()).headers,
        },
      );
      expect(response.status).toBe(201);
    });
  });
});
