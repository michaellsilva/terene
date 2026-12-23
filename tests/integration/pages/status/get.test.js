import database from "#infra/database.js";
import orchestrator from "#tests/orchestrator.js";
import seed from "#tests/seed.js";

const BETA = { code: "20", name: "Cidade Beta" };

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

async function getPage(options) {
  const response = await fetch(
    `${orchestrator.origin}/status`,
    options ?? (await orchestrator.asOperator()),
  );
  expect(response.status).toBe(200);
  return response.text();
}

// The text a person reads, without tags and the markers React leaves between pieces of text
function textOf(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/g, " ")
    .replace(/<!-- -->/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");
}

describe("GET /status", () => {
  describe("Anonymous user", () => {
    test("Goes to the login, and back here after it", async () => {
      const response = await fetch(`${orchestrator.origin}/status`, {
        redirect: "manual",
      });

      expect(response.status).toBe(307);
      expect(response.headers.get("location")).toBe("/login?next=%2Fstatus");
    });
  });

  describe("User without the feature", () => {
    test("Sees that the account may not open the screen", async () => {
      const { user, cookie } = await orchestrator.createAuthenticatedUser();
      await database.query({
        text: "UPDATE users SET features = array_remove(features, 'read:reading') WHERE id = $1;",
        values: [user.id],
      });

      const html = await getPage({ headers: { cookie } });

      expect(html).toContain(
        "Sua conta não tem permissão para ver esta tela. Peça a um administrador.",
      );
      expect(html).not.toContain("Leitura automática");
      expect(html).not.toContain('href="/status"');
    });
  });

  describe("Default user", () => {
    test("Before the worker ever started", async () => {
      const html = await getPage();
      const text = textOf(html);

      expect(text).toContain(
        "Worker Nunca ligado ainda não se conectou à fila",
      );
      expect(text).toContain(
        "O worker não está respondendo. Enquanto ele estiver fora, nada é lido: as leituras e verificações pedidas esperam na fila e começam quando ele voltar.",
      );
      expect(text).toContain("Leitura automática Desligada");
      expect(text).toMatch(/Banco de dados \d+ conexões abertas de 100 /);
      // The database version only for administrators
      expect(text).not.toContain("Postgres");
      expect(text).toContain("Nenhuma leitura ainda.");
      expect(text).toContain("Nenhuma verificação ainda.");
      // Every screen links here from the bar on top
      expect(html).toContain('href="/status"');
    });

    describe("With the worker", () => {
      let worker;

      afterAll(async () => {
        if (worker.exitCode === null && worker.signalCode === null) {
          await orchestrator.stopWorker(worker);
        }
      });

      test("Says it is up, and when the nightly reading runs", async () => {
        worker = await orchestrator.startWorker();

        const text = textOf(await getPage());

        expect(text).toMatch(
          /Worker Ligado desde \d{2}\/\d{2} às \d{2}h\d{2} · último sinal há \d+ s/,
        );
        expect(text).toContain(
          "Leitura automática 3h00 todo dia · horário de Brasília",
        );
        // .env.test turns the launch round off
        expect(text).toContain("Rodada do lançamento Desligada");
        // And the queue round
        expect(text).toContain("Fila de conferência Desligada");
        expect(text).not.toContain("O worker não está respondendo");
      });

      // Two ways to write the same times
      test.each(["0,30 7-21 * * *", "*/30 7-21 * * *"])(
        "Says when the launch round runs (%s)",
        async (cron) => {
          await orchestrator.stopWorker(worker);
          worker = await orchestrator.startWorker({
            env: { LAUNCH_ROUND_CRON: cron },
          });

          const text = textOf(await getPage());

          expect(text).toContain(
            "Rodada do lançamento A cada 30 min das 7h às 21h30 · só as cidades em lançamento · horário de Brasília",
          );
        },
      );

      test.each([
        [
          "15 8-18 * * 1-5",
          "A cada hora das 8h15 às 18h15, em dias úteis · horário de Brasília",
        ],
        [
          "0 7-19 * * *",
          "A cada hora das 7h00 às 19h00, todos os dias, menos feriados · horário de Brasília",
        ],
        ["0 9,14 * * 1-5", "Agendada 0 9,14 * * 1-5 · horário de Brasília"],
      ])("Says when the review queue is read (%s)", async (cron, expected) => {
        await orchestrator.stopWorker(worker);
        worker = await orchestrator.startWorker({
          env: { REVIEW_QUEUE_CRON: cron },
        });

        expect(textOf(await getPage())).toContain(
          `Fila de conferência ${expected}`,
        );
      });

      test("Says when it was shut down", async () => {
        await orchestrator.stopWorker(worker);

        const text = textOf(await getPage());

        expect(text).toMatch(
          /Worker Desligado desligado em \d{2}\/\d{2} às \d{2}h\d{2}/,
        );
        expect(text).toContain("O worker não está respondendo.");
        // The schedule stays for the next time it starts
        expect(text).toContain("Leitura automática 3h00");
      });

      test("Says when it stopped answering without shutting down", async () => {
        worker = await orchestrator.startWorker();
        const exited = new Promise((resolve) => worker.once("exit", resolve));
        worker.kill("SIGKILL");
        await exited;
        // Its last heartbeat, long enough ago for pg-boss to count three missed ones
        await database.query(
          "UPDATE pgboss.instance SET heartbeat_on = '2026-12-06T22:40:00Z' WHERE stopped_on IS NULL;",
        );

        const text = textOf(await getPage());

        // 22:40 UTC is 19:40 in Brasília
        expect(text).toContain(
          "Worker Sem sinal último sinal em 06/12 às 19h40",
        );
        expect(text).toContain("O worker não está respondendo.");
      });
    });

    test("With the nightly reading at another time", async () => {
      await database.query(
        "UPDATE pgboss.schedule SET cron = '30 1 * * 1-5' WHERE name = 'nightly-refresh';",
      );

      const text = textOf(await getPage());

      expect(text).toContain(
        "Leitura automática Agendada 30 1 * * 1-5 · horário de Brasília",
      );
    });

    describe("With readings and signature sweeps", () => {
      beforeAll(async () => {
        await seed.insertDoneReading({
          at: "2026-12-05T06:00:00Z",
          totals: [
            {
              development: "Residencial Alfa",
              status: "approved",
              count: 1298,
            },
          ],
          chat: { total: 129, read: 129, finished: true },
        });
        // Read the list, still reading the chats
        await seed.insertDoneReading({
          at: new Date(Date.now() - 3 * 60_000).toISOString(),
          totals: [
            {
              development: "Residencial Alfa",
              status: "approved",
              count: 1310,
            },
          ],
          chat: { total: 224, read: 22, failed: 2 },
        });
        await database.query(`
          INSERT INTO readings (status, error, created_at, started_at, finished_at)
          VALUES (
            'failed',
            '{"name": "SourceError", "message": "O sistema de origem recusou o login.", "action": "Confira a conta."}',
            '2026-12-04T06:00:00Z', '2026-12-04T06:00:00Z', '2026-12-04T06:00:30Z'
          );
          INSERT INTO readings (status, passes, created_at, started_at, finished_at)
          VALUES (
            'mismatched', 4, '2026-12-03T06:00:00Z', '2026-12-03T06:00:00Z', '2026-12-03T06:02:00Z'
          );
          INSERT INTO readings (status, cities, created_at, started_at)
          VALUES (
            'running',
            '[
              {"code": "10", "name": "Cidade Alfa", "status": "done", "passes": 2},
              {"code": "20", "name": null, "status": "reading", "passes": 0}
            ]',
            now() - interval '2 minutes', now() - interval '2 minutes'
          );
          INSERT INTO readings (status) VALUES ('queued');

          INSERT INTO signature_sweeps (
            status, contract_count, listed_count, target_count, checked_count, failed_count,
            created_at, started_at, finished_at
          )
          VALUES (
            'done', 2101, 2101, 395, 360, 35,
            '2026-12-05T06:01:00Z', '2026-12-05T06:01:00Z', '2026-12-05T06:16:00Z'
          );
          INSERT INTO signature_sweeps (
            status, contract_count, listed_count, target_count, checked_count, error,
            created_at, started_at, finished_at
          )
          VALUES (
            'failed', 2090, 2090, 400, 50,
            '{"name": "InterruptedError", "message": "A verificação das assinaturas parou no meio porque o worker foi desligado ou parado.", "action": "Clique em Verificar assinaturas para continuar."}',
            '2026-12-04T06:01:00Z', '2026-12-04T06:01:00Z', '2026-12-04T06:04:00Z'
          );
          INSERT INTO signature_sweeps (
            status, contract_count, listed_count, target_count, checked_count, failed_count,
            created_at, started_at
          )
          VALUES (
            'running', 2110, 2110, 300, 120, 3, now() - interval '5 minutes', now() - interval '5 minutes'
          );
          INSERT INTO signature_sweeps (
            status, contract_count, listed_count, target_count, checked_count, failed_count,
            waiting_count, created_at, started_at, finished_at
          )
          VALUES (
            'done', 2120, 2120, 410, 240, 0, 170,
            '2026-12-06T06:01:00Z', '2026-12-06T06:01:00Z', '2026-12-06T06:41:00Z'
          );
        `);
      });

      test("Lists the latest readings, with how each one went", async () => {
        const text = textOf(await getPage());

        expect(text).toMatch(/\d{2}h\d{2} Na fila – – – /);
        expect(text).toMatch(
          /\d{2}h\d{2} Lendo a lista \(cidade 2 de 2\) 2 min – – /,
        );
        expect(text).toMatch(
          /\d{2}h\d{2} Lendo os chats 3 min 1\.310 22 de 224 \(2 falharam\) /,
        );
        expect(text).toContain(
          "05/12 às 03h00 Concluída 1 min 1.298 129 de 129",
        );
        expect(text).toContain(
          "04/12 às 03h00 Falhou O sistema de origem recusou o login. 30 s – –",
        );
        expect(text).toContain(
          "03/12 às 03h00 Não fechou Entraram ou saíram contratos da lista durante as passadas. 2 min – –",
        );
        // The newest first
        const order = [
          "Na fila",
          "Lendo a lista",
          "Lendo os chats",
          "05/12 às 03h00",
        ].map((row) => text.indexOf(row));
        expect(order).toEqual(
          order.toSorted((first, second) => first - second),
        );
      });

      test("Says which city a reading and a sweep of the launch round read", async () => {
        await seed.insertDoneReading({
          at: "2026-12-02T13:30:00Z",
          onlyCities: ["20"],
          totals: [
            {
              city: "Cidade Alfa",
              development: "Residencial Alfa",
              status: "approved",
              count: 1200,
            },
            {
              city: "Cidade Beta",
              development: "Jardim Delta",
              status: "approved",
              count: 35,
            },
          ],
          cities: [
            { code: "10", name: "Cidade Alfa", readAt: "2026-12-02T06:00:00Z" },
            BETA,
          ],
        });
        await database.query(`
          INSERT INTO signature_sweeps (
            status, only_cities, contract_count, listed_count, target_count, checked_count,
            failed_count, created_at, started_at, finished_at
          )
          VALUES (
            'done', '{20}', 35, 35, 10, 10, 0,
            '2026-12-02T13:36:00Z', '2026-12-02T13:36:00Z', '2026-12-02T13:40:00Z'
          );
        `);

        const text = textOf(await getPage());

        // The contracts it read, without the ones of the city it took in from the reading before
        expect(text).toContain(
          "02/12 às 10h30 Só Cidade Beta Concluída 0 s 35 –",
        );
        expect(text).toContain(
          "02/12 às 10h36 Só Cidade Beta Concluída 4 min 35 25 10 de 10 0",
        );
      });

      test("Lists the latest signature sweeps, with how each one went", async () => {
        const text = textOf(await getPage());

        expect(text).toMatch(
          /\d{2}h\d{2} Lendo quem assinou 5 min 2\.110 1\.810 120 de 300 3 /,
        );
        expect(text).toContain(
          "05/12 às 03h01 Concluída 15 min 2.101 1.706 360 de 395 35",
        );
        expect(text).toContain(
          "04/12 às 03h01 Falhou A verificação das assinaturas parou no meio porque o worker foi desligado ou parado. 3 min 2.090 1.690 50 de 400 0",
        );
        // The requests left at the sweeps' share of the day's limit
        expect(text).toContain(
          "06/12 às 03h01 Concluída 40 min 2.120 1.710 240 de 410 (170 para amanhã) 0",
        );
      });
    });

    describe("With the day's limits of requests to the source system", () => {
      beforeEach(async () => {
        await database.query("TRUNCATE source_usage;");
      });

      test("Says how much of each limit went today", async () => {
        await database.query(`
          INSERT INTO source_usage (day, kind, count, daily_limit)
          VALUES
            ((now() AT TIME ZONE 'America/Sao_Paulo')::date, 'signature_detail', 240, 300),
            ((now() AT TIME ZONE 'America/Sao_Paulo')::date - 1, 'signature_detail', 300, 300),
            ((now() AT TIME ZONE 'America/Sao_Paulo')::date - 1, 'registration', 400, 400);
        `);

        const text = textOf(await getPage());

        expect(text).toContain(
          "Assinaturas hoje 240 de 300 consultas ao sistema de origem · até 240 nas verificações, o resto no menu e no bot",
        );
        // Nothing of it went today yet
        expect(text).toContain(
          "Cadastros hoje 0 de 400 consultas ao sistema de origem · até 320 na auditoria, o resto no bot",
        );
      });

      test("Says how much the daytime audit asked for, apart from the other registrations", async () => {
        await database.query(`
          INSERT INTO source_usage (day, kind, count, daily_limit)
          VALUES ((now() AT TIME ZONE 'America/Sao_Paulo')::date, 'daytime_registration', 120, 500);
        `);

        const text = textOf(await getPage());

        expect(text).toContain(
          "Auditoria de dia 120 de 500 consultas de cadastro ao sistema de origem, à parte das outras",
        );
        expect(text).not.toContain("Cadastros hoje");
      });

      test("Says nothing of a limit the worker never counted", async () => {
        const text = textOf(await getPage());

        expect(text).not.toContain("Auditoria de dia");

        expect(text).not.toContain("Assinaturas hoje");
        expect(text).not.toContain("Cadastros hoje");
      });
    });
  });

  describe("Admin user", () => {
    test("Sees the database version too", async () => {
      const text = textOf(await getPage(await orchestrator.asAdministrator()));

      expect(text).toMatch(/conexões abertas de 100 · Postgres \d+/);
    });

    test("Has the panic button that stops the worker, which nobody else has", async () => {
      await database.query("TRUNCATE worker_pauses;");
      const html = await getPage(await orchestrator.asAdministrator());

      expect(textOf(html)).toContain(
        "Botão de pânico Para na hora tudo o que o Terene pede ao sistema de origem: leituras, chats, assinaturas, bot e ações.",
      );
      expect(html).toContain(">Parar o worker</button>");
      expect(await getPage()).not.toContain("Parar o worker");
    });

    test("Says to everyone that the worker is stopped, and who stopped it", async () => {
      await database.query("TRUNCATE worker_pauses;");
      await fetch(
        `${orchestrator.origin}/api/v1/worker-pause`,
        await orchestrator.asAdministrator({ method: "POST" }),
      );

      const html = await getPage(await orchestrator.asAdministrator());
      expect(textOf(html)).toMatch(
        /Worker parado Parado por administrador em \d{2}\/\d{2} às \d{2}h\d{2}\. Nada vai para o sistema de origem/,
      );
      expect(html).toContain(">Ligar o worker</button>");

      // Whoever only sees the page reads it, without the button
      const seen = await getPage();
      expect(textOf(seen)).toContain("Worker parado Parado por administrador");
      expect(seen).not.toContain("Ligar o worker");

      await database.query("TRUNCATE worker_pauses;");
    });
  });

  describe("User limited to some cities", () => {
    test("Sees no counter of every city when it sees none", async () => {
      const { cookie } = await orchestrator.createAuthenticatedUser({
        cities: [],
      });

      const text = textOf(await getPage({ headers: { cookie } }));

      // The sweeps count the requests of every city
      expect(text).toContain("05/12 às 03h01 Concluída 15 min – – – –");
      // No contract of its cities, and the chats of every city left out, with the same duration
      expect(text).toContain("05/12 às 03h00 Concluída 1 min 0 –");
      // The worker is not data of a city
      expect(text).toContain("Worker Sem sinal");
    });

    test("Counts in each reading only the contracts of its cities", async () => {
      await seed.insertDoneReading({
        at: "2026-12-02T06:00:00Z",
        cities: [seed.CITY, BETA],
        totals: [
          {
            city: "Cidade Alfa",
            development: "Residencial Alfa",
            status: "approved",
            count: 100,
          },
          {
            city: "Cidade Beta",
            development: "Jardim Delta",
            status: "approved",
            count: 20,
          },
        ],
      });
      const { cookie } = await orchestrator.createAuthenticatedUser({
        cities: ["20"],
      });

      const limited = textOf(await getPage({ headers: { cookie } }));
      const everyCity = textOf(await getPage());

      expect(limited).toContain("02/12 às 03h00 Concluída 0 s 20 –");
      expect(everyCity).toContain("02/12 às 03h00 Concluída 0 s 120 –");
    });
  });
});
