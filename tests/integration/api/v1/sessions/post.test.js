import database from "#infra/database.js";
import orchestrator from "#tests/orchestrator.js";

const THIRTY_DAYS_IN_SECONDS = 30 * 24 * 60 * 60;

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

beforeEach(async () => {
  await orchestrator.deleteAllEmails();
});

// The address is the one Vercel would put in x-forwarded-for: each test of the limits comes from its own
async function post(body, { address } = {}) {
  return fetch(`${orchestrator.origin}/api/v1/sessions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(address && { "x-forwarded-for": address }),
    },
    body: JSON.stringify(body),
  });
}

async function createActivatedUser(email) {
  return orchestrator.activateUser(
    await orchestrator.createUser({ email, password: "senha-certa-1" }),
  );
}

// The counted attempts get older, as if the minutes had passed
async function passMinutes(minutes) {
  await database.query({
    text: "UPDATE rate_limit_hits SET hit_at = hit_at - make_interval(mins => $1);",
    values: [minutes],
  });
}

function tooManyAttempts(minutes) {
  return {
    name: "TooManyRequestsError",
    message: "Muitas tentativas de login seguidas.",
    action: `Espere ${minutes} minutos e tente de novo.`,
    status_code: 429,
  };
}

const wrongCredentials = {
  name: "UnauthorizedError",
  message: "Email ou senha não conferem.",
  action: "Confira o email e a senha e tente de novo.",
  status_code: 401,
};

describe("POST /api/v1/sessions", () => {
  describe("Anonymous user", () => {
    describe("With the right email and password", () => {
      test("Opens a session and sends its cookie", async () => {
        const created = await orchestrator.activateUser(
          await orchestrator.createUser({
            email: "certo@example.com",
            password: "senha-certa-1",
          }),
        );

        const response = await post({
          email: "CERTO@example.com",
          password: "senha-certa-1",
        });
        expect(response.status).toBe(201);

        const responseBody = await response.json();

        expect(responseBody).toEqual({
          id: expect.stringMatching(/^[0-9a-f-]{36}$/),
          expires_at: expect.any(String),
          created_at: expect.any(String),
          updated_at: expect.any(String),
        });

        const lifetime =
          Date.parse(responseBody.expires_at) -
          Date.parse(responseBody.created_at);
        expect(Math.round(lifetime / 1000 / 60)).toBe(30 * 24 * 60);

        const setCookie = response.headers.get("set-cookie");
        const token = setCookie.match(/^session_id=([\w-]+);/)?.[1];

        expect(token).toHaveLength(64);
        expect(setCookie).toContain(`Max-Age=${THIRTY_DAYS_IN_SECONDS}`);
        expect(setCookie).toContain("Path=/");
        expect(setCookie).toContain("HttpOnly");
        expect(setCookie).toContain("SameSite=Lax");

        // Only the token's hash is kept
        const stored = await database.query({
          text: "SELECT token_hash FROM sessions WHERE user_id = $1;",
          values: [created.id],
        });
        expect(stored.rows).toHaveLength(1);
        expect(stored.rows[0].token_hash).toMatch(/^[0-9a-f]{64}$/);
        expect(stored.rows[0].token_hash).not.toBe(token);
      });
    });

    describe("With wrong credentials", () => {
      test("The wrong password", async () => {
        await orchestrator.activateUser(
          await orchestrator.createUser({
            email: "senha.errada@example.com",
            password: "senha-certa-1",
          }),
        );

        const response = await post({
          email: "senha.errada@example.com",
          password: "senha-errada-1",
        });
        expect(response.status).toBe(401);
        expect(await response.json()).toEqual(wrongCredentials);
      });

      test("An email without an account, with the same answer", async () => {
        const response = await post({
          email: "ninguem@example.com",
          password: "senha-certa-1",
        });
        expect(response.status).toBe(401);
        expect(await response.json()).toEqual(wrongCredentials);
      });

      test("Nothing at all", async () => {
        const response = await post({});
        expect(response.status).toBe(401);
        expect(await response.json()).toEqual(wrongCredentials);
      });
    });

    describe("With an account that cannot log in", () => {
      test("Not activated yet: refuses and emails a new link", async () => {
        await orchestrator.createUser({
          username: "sem.ativar",
          email: "sem.ativar@example.com",
          password: "senha-certa-1",
        });

        const response = await post({
          email: "sem.ativar@example.com",
          password: "senha-certa-1",
        });
        expect(response.status).toBe(403);

        expect(await response.json()).toEqual({
          name: "ForbiddenError",
          message: "Sua conta ainda não foi ativada.",
          action: "Enviamos um novo link de ativação para o seu email.",
          status_code: 403,
        });

        const email = await orchestrator.getLastEmail();
        expect(email.to).toEqual(["sem.ativar@example.com"]);
        expect(email.text).toContain("/cadastro/ativar/");
      });

      test("Not activated and the wrong password: no email goes out", async () => {
        await orchestrator.createUser({
          email: "sem.ativar.2@example.com",
          password: "senha-certa-1",
        });

        const response = await post({
          email: "sem.ativar.2@example.com",
          password: "senha-errada-1",
        });
        expect(response.status).toBe(401);
        expect(await orchestrator.getLastEmail()).toBeNull();
      });

      // Someone who signed up with another person's email, and knows the password, cannot flood that inbox
      test("Not activated: three new links an hour, then it waits", async () => {
        await orchestrator.createUser({
          email: "insistente@example.com",
          password: "senha-certa-1",
        });

        for (let attempt = 1; attempt <= 3; attempt++) {
          await orchestrator.deleteAllEmails();
          const response = await post({
            email: "insistente@example.com",
            password: "senha-certa-1",
          });
          expect(response.status).toBe(403);
          expect((await orchestrator.getLastEmail()).to).toEqual([
            "insistente@example.com",
          ]);
        }

        await orchestrator.deleteAllEmails();
        const fourth = await post({
          email: "insistente@example.com",
          password: "senha-certa-1",
        });
        expect(fourth.status).toBe(429);
        expect(await fourth.json()).toEqual({
          name: "TooManyRequestsError",
          message: "Muitos emails de ativação seguidos.",
          action: "Espere 60 minutos e tente de novo.",
          status_code: 429,
        });
        expect(await orchestrator.getLastEmail()).toBeNull();

        // An hour later the person gets a new link again
        await passMinutes(60);
        const later = await post({
          email: "insistente@example.com",
          password: "senha-certa-1",
        });
        expect(later.status).toBe(403);
      });

      test("Blocked by an administrator", async () => {
        const created = await orchestrator.activateUser(
          await orchestrator.createUser({
            email: "bloqueado@example.com",
            password: "senha-certa-1",
          }),
        );
        await database.query({
          text: "UPDATE users SET features = '{}' WHERE id = $1;",
          values: [created.id],
        });

        const response = await post({
          email: "bloqueado@example.com",
          password: "senha-certa-1",
        });
        expect(response.status).toBe(403);
        expect(await response.json()).toEqual(
          orchestrator.forbidden("create:session"),
        );
      });
    });

    describe("Too many failed attempts", () => {
      test("Five wrong passwords block the email for 15 minutes, even with the right password and from elsewhere", async () => {
        await createActivatedUser("chutado@example.com");

        for (let attempt = 1; attempt <= 5; attempt++) {
          const response = await post(
            { email: "chutado@example.com", password: `chute-${attempt}` },
            { address: "203.0.113.10" },
          );
          expect(response.status).toBe(401);
        }

        const blocked = await post(
          { email: "Chutado@example.com", password: "senha-certa-1" },
          { address: "203.0.113.10" },
        );
        expect(blocked.status).toBe(429);

        const retryAfter = Number(blocked.headers.get("retry-after"));

        expect(retryAfter).toBeGreaterThan(14 * 60);
        expect(retryAfter).toBeLessThanOrEqual(15 * 60);
        expect(await blocked.json()).toEqual(tooManyAttempts(15));

        const elsewhere = await post(
          { email: "chutado@example.com", password: "senha-certa-1" },
          { address: "198.51.100.10" },
        );
        expect(elsewhere.status).toBe(429);

        // Once the window passed, the attempts no longer count
        await passMinutes(15);

        const later = await post(
          { email: "chutado@example.com", password: "senha-certa-1" },
          { address: "203.0.113.10" },
        );
        expect(later.status).toBe(201);
      });

      test("An email without an account is blocked the same way, so the limit does not tell them apart", async () => {
        for (let attempt = 1; attempt <= 5; attempt++) {
          const response = await post(
            { email: "fantasma@example.com", password: `chute-${attempt}` },
            { address: "203.0.113.11" },
          );
          expect(response.status).toBe(401);
        }

        const blocked = await post(
          { email: "fantasma@example.com", password: "chute-6" },
          { address: "203.0.113.11" },
        );
        expect(blocked.status).toBe(429);
        expect(await blocked.json()).toEqual(tooManyAttempts(15));
      });

      test("The right password clears the count of the email", async () => {
        await createActivatedUser("distraido@example.com");

        async function wrong(times) {
          for (let attempt = 1; attempt <= times; attempt++) {
            const response = await post(
              { email: "distraido@example.com", password: "senha-errada-1" },
              { address: "203.0.113.20" },
            );
            expect(response.status).toBe(401);
          }
        }

        await wrong(4);

        const right = await post(
          { email: "distraido@example.com", password: "senha-certa-1" },
          { address: "203.0.113.20" },
        );
        expect(right.status).toBe(201);

        await wrong(4);
      });

      test("Twenty failures from one address block it for any email, while other addresses still get in", async () => {
        await createActivatedUser("vizinho@example.com");

        for (let attempt = 1; attempt <= 20; attempt++) {
          const response = await post(
            {
              email: `tentativa.${attempt}@example.com`,
              password: "senha-qualquer-1",
            },
            { address: "203.0.113.30" },
          );
          expect(response.status).toBe(401);
        }

        for (const address of ["203.0.113.30", "::ffff:203.0.113.30"]) {
          const blocked = await post(
            { email: "vizinho@example.com", password: "senha-certa-1" },
            { address },
          );
          expect(blocked.status).toBe(429);
          expect(await blocked.json()).toEqual(tooManyAttempts(15));
        }

        const elsewhere = await post(
          { email: "vizinho@example.com", password: "senha-certa-1" },
          { address: "203.0.113.31" },
        );
        expect(elsewhere.status).toBe(201);
      });

      test("An IPv6 address counts by its /64 network", async () => {
        await createActivatedUser("ipv6@example.com");

        for (let attempt = 1; attempt <= 20; attempt++) {
          const response = await post(
            {
              email: `ipv6.${attempt}@example.com`,
              password: "senha-qualquer-1",
            },
            { address: `2001:db8:1:2::${attempt.toString(16)}` },
          );
          expect(response.status).toBe(401);
        }

        const sameNetwork = await post(
          { email: "ipv6@example.com", password: "senha-certa-1" },
          { address: "2001:0db8:0001:0002:abcd::9" },
        );
        expect(sameNetwork.status).toBe(429);

        const otherNetwork = await post(
          { email: "ipv6@example.com", password: "senha-certa-1" },
          { address: "2001:db8:1:3::1" },
        );
        expect(otherNetwork.status).toBe(201);
      });

      // Without waiting for each other, all of them would pass the count before any was saved
      test("Wrong passwords sent at once count one by one", async () => {
        await createActivatedUser("rajada@example.com");

        const answers = await Promise.all(
          Array.from({ length: 12 }, (_, index) =>
            post(
              { email: "rajada@example.com", password: `chute-${index}` },
              { address: "203.0.113.40" },
            ),
          ),
        );

        expect(answers.map((answer) => answer.status).sort()).toEqual([
          ...Array(5).fill(401),
          ...Array(7).fill(429),
        ]);
      });

      test("Emails tried at once from one address count one by one", async () => {
        const answers = await Promise.all(
          Array.from({ length: 25 }, (_, index) =>
            post(
              {
                email: `rajada.${index}@example.com`,
                password: "senha-qualquer-1",
              },
              { address: "203.0.113.41" },
            ),
          ),
        );

        expect(answers.map((answer) => answer.status).sort()).toEqual([
          ...Array(20).fill(401),
          ...Array(5).fill(429),
        ]);
      });

      test("Keeps neither the emails nor the addresses, only their hashes", async () => {
        const columns = await database.query(
          "SELECT column_name FROM information_schema.columns WHERE table_name = 'rate_limit_hits' ORDER BY column_name;",
        );
        expect(columns.rows.map((row) => row.column_name)).toEqual([
          "hit_at",
          "id",
          "key_hash",
        ]);

        const stored = await database.query(
          "SELECT key_hash FROM rate_limit_hits;",
        );
        expect(stored.rows.length).toBeGreaterThan(0);

        for (const row of stored.rows) {
          expect(row.key_hash).toMatch(/^[0-9a-f]{64}$/);
        }
      });
    });
  });
});
