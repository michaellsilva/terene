import database from "#infra/database.js";
import authorization from "#models/authorization.js";
import orchestrator from "#tests/orchestrator.js";
import seed from "#tests/seed.js";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

// What a reading saw in the chat of contract 3
const PENDENCY = {
  items: [
    ...[
      "Comprovante de endereço",
      "Documento de identidade",
      "Certidão de casamento",
    ].map((text) => ({
      kind: "missing",
      text,
      from: "automatic",
      at: "2026-12-01T14:00:00.000Z",
    })),
    {
      kind: "signature",
      role: "buyer",
      from: "automatic",
      at: "2026-12-01T14:00:00.000Z",
    },
    {
      kind: "request",
      field: "Endereço › CEP",
      description: null,
      status: "in_progress",
      from: "admin",
      at: "2026-12-01T15:00:00.000Z",
    },
    {
      kind: "request",
      field: "Dados Pessoais › Estado Civil",
      description: "ANEXAR CERTIDÃO DE NASCIMENTO E CPF",
      status: "open",
      from: "admin",
      at: "2026-12-01T15:05:00.000Z",
    },
  ],
  automatic: { at: "2026-12-01T14:00:00.000Z", clear: false },
  last_message: { from: "broker", at: "2026-12-02T15:10:00.000Z" },
};

// What the reviewer wrote in two of them, one too long for the cell
const LONG_DESCRIPTIONS = {
  "Regime de Bens": "Informar o regime conforme a certidão",
  Nacionalidade:
    "CORRIGIR A NACIONALIDADE NO CADASTRO, POIS NO DOCUMENTO DE IDENTIDADE CONSTA BRASILEIRA E NO CADASTRO FOI INFORMADA OUTRA NACIONALIDADE",
};

// Eleven fields to fix and a long list of missing documents, as a real chat can have
const LONG_PENDENCY = {
  items: [
    ...[
      "Sexo",
      "Nascimento",
      "CPF",
      "Naturalidade",
      "Tipo de Pessoa",
      "Regime de Bens",
      "Data de casamento/união",
      "Nacionalidade",
      "RG",
      "Órgão Expedidor",
      "Nome",
    ].map((field) => ({
      kind: "request",
      field: `Dados Pessoais › ${field}`,
      description: LONG_DESCRIPTIONS[field] ?? null,
      status: field === "Nome" ? "in_progress" : "open",
      from: "reviewer",
      at: "2026-12-01T15:00:00.000Z",
    })),
    ...[
      "Documento de identidade (RG ou CNH), frente e verso",
      "Comprovante de endereço: conta de luz ou água dos últimos 90 dias",
      "Comprovante de endereço legível",
      "Certidão de casamento",
      "Documento de identidade (RG ou CNH), frente e verso",
    ].map((text) => ({
      kind: "missing",
      text,
      from: "automatic",
      at: "2026-12-01T14:00:00.000Z",
    })),
  ],
  automatic: { at: "2026-12-01T14:00:00.000Z", clear: false },
  last_message: { from: "reviewer", at: "2026-12-01T15:00:00.000Z" },
};

async function getPage(path) {
  const response = await fetch(
    `${orchestrator.origin}${path}`,
    await orchestrator.asOperator(),
  );
  expect(response.status).toBe(200);
  return response.text();
}

// The rows of the list, as text, with the name of each development above its contracts
function rowsOf(html) {
  return textOf(
    html.slice(html.indexOf("<tbody"), html.lastIndexOf("</tbody>")),
  );
}

// The text a person reads, without tags and the markers React leaves between pieces of text
function textOf(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");
}

describe("GET /contratos", () => {
  describe("Anonymous user", () => {
    test("Goes to the login, and back here after it", async () => {
      const response = await fetch(
        `${orchestrator.origin}/contratos?status=pending`,
        {
          redirect: "manual",
        },
      );

      expect(response.status).toBe(307);
      expect(response.headers.get("location")).toBe(
        "/login?next=%2Fcontratos%3Fstatus%3Dpending",
      );
    });
  });

  describe("User without the feature", () => {
    test("Sees that the account may not open the screen", async () => {
      const { user, cookie } = await orchestrator.createAuthenticatedUser();
      await database.query({
        text: "UPDATE users SET features = array_remove(features, 'read:contract') WHERE id = $1;",
        values: [user.id],
      });

      const response = await fetch(
        `${orchestrator.origin}/contratos?status=pending`,
        { headers: { cookie } },
      );
      expect(response.status).toBe(200);

      const html = await response.text();

      expect(html).toContain(
        "Sua conta não tem permissão para ver esta tela. Peça a um administrador.",
      );
      expect(html).not.toContain("<table");
    });
  });

  describe("Default user", () => {
    test("With no finished reading", async () => {
      const html = await getPage("/contratos");

      expect(html).toContain("Nenhuma leitura concluída ainda.");
    });

    describe("With the contracts of a reading", () => {
      beforeAll(async () => {
        const readingId = await seed.insertDoneReading({
          at: "2026-12-01T16:00:00Z",
        });
        await seed.insertContracts(readingId, [
          [
            1,
            "Residencial Alfa",
            "QD 10 LT 1",
            "Ana Corretora",
            "Bia Atendente",
            "approved",
            "missing_broker",
          ],
          [
            2,
            "Residencial Alfa",
            "QD 9 LT 12",
            "Caio Corretor",
            "Bia Atendente",
            "approved",
            "company_only",
          ],
          [
            3,
            "Residencial Alfa",
            "QD 1 LT 1",
            "Dani Corretora",
            "Edu Atendente",
            "pending",
            null,
            PENDENCY,
          ],
          [
            4,
            "Jardim Beta",
            "QD 2 LT 3",
            "Fabi Corretora",
            "Edu Atendente",
            "approved",
            "missing_buyer",
          ],
          [
            5,
            "Jardim Beta",
            "QD 4 LT 5",
            "Gil Corretor",
            "Edu Atendente",
            "pending",
            null,
          ],
          [
            6,
            "Jardim Beta",
            "QD 7 LT 1",
            "Hugo Corretor",
            "Ivo Atendente",
            "approved_with_pending",
            "missing_buyer",
            LONG_PENDENCY,
          ],
        ]);
      });

      test("Shows the approved contracts that lack a signature, with block, lot, broker and attendant", async () => {
        const html = await getPage(
          "/contratos?empreendimento=Residencial+Alfa",
        );

        expect(html).toContain(">Contratos</h1>");
        expect(html).toContain('aria-label="Empreendimento: Residencial Alfa"');
        expect(html).toContain(
          "Posição de 01/12 às 13h00 · assinaturas ainda não verificadas",
        );
        // The development once, above its contracts, instead of a column of it
        expect(rowsOf(html)).toContain("Residencial Alfa 1 contrato 1 QD 10");
        expect(html).not.toContain(">Empreendimento</th>");
        expect(html).toContain("Verificar assinaturas");
        // The contract's code first, then block and lot together as the identifier, and no sending date
        expect(html).toContain(">Código</th>");
        expect(html).toContain(">Identificador</th>");
        expect(html).not.toContain(">Unidade</th>");
        expect(textOf(html)).toContain(
          "1 QD 10 LT 1 Ana Corretora Bia Atendente",
        );
        expect(html).not.toContain("Enviado em");
        expect(html).toContain("Ana Corretora");
        expect(html).toContain("Bia Atendente");
        expect(html).toContain("Falta o corretor");
        expect(html).toContain('title="Verificada em 01/12 às 12h30"');
        // Only the contract lacking a signature, and never the client's name
        expect(html).not.toContain("Caio Corretor");
        expect(html).not.toContain("Fabi Corretora");
        expect(html).not.toContain("Cliente Secreto");
        expect(html).not.toContain(">Pendência</th>");
      });

      test("Shows the contracts with a pendência with a short summary of their chat and their signature", async () => {
        const html = await getPage(
          "/contratos?empreendimento=Residencial+Alfa&status=pending",
        );
        const text = textOf(html);

        expect(text).toContain("Dani Corretora");
        expect(text).toContain("Edu Atendente");
        expect(text).not.toContain("Ana Corretora");

        expect(html).toContain(">Pendência</th>");
        expect(text).toContain("Corrigir: CEP (em andamento)");
        // What the reviewer asked, as a sentence, under the field's name
        expect(text).toContain(
          "Estado civil: Anexar certidão de nascimento e CPF",
        );
        expect(text).not.toContain("Corrigir: estado civil");
        expect(text).toContain(
          "Falta: comprovante de endereço, documento de identidade e certidão de casamento",
        );
        expect(text).toContain("Falta assinar: comprador");
        expect(html).toContain(">Última mensagem</th>");
        expect(rowsOf(html)).toContain("Corretor, 02/12");
        expect(text).not.toContain("ver itens");

        // The signature too, with its filters and the button to check them
        expect(html).toContain(">Assinatura</th>");
        expect(text).toContain("Ainda não verificado");
        expect(text).toContain("Verificar assinaturas");
        expect(html).toContain('aria-label="Atualizar QD 1 LT 1"');
      });

      test("Shows no filter of the integration while it was never seen", async () => {
        const text = textOf(await getPage("/contratos"));

        expect(text).not.toContain("Integração");
        expect(text).not.toContain("Sem integração");
      });

      test("Shows only the signature filters that have contracts, and all of them first", async () => {
        const html = await getPage(
          "/contratos?empreendimento=Residencial+Alfa&assinatura=all",
        );
        const text = textOf(html);

        expect(text).toContain(
          "Assinatura Todos 2 Falta corretor ou comprador 1 Falta o corretor 1 Só falta a empresa 1 ",
        );
        expect(text).not.toContain("Sem verificação");
        expect(text).not.toContain("Assinados");

        // The one chosen stays, even without contracts
        const none = await getPage(
          "/contratos?empreendimento=Residencial+Alfa&assinatura=signed",
        );
        expect(textOf(none)).toContain("Assinados 0");
        expect(none).toContain("Nenhum contrato neste filtro.");
      });

      test("Counts the fields and items of a long pendência, with the whole list a click away", async () => {
        const html = await getPage(
          "/contratos?empreendimento=Jardim+Beta&status=approved_with_pending",
        );
        const text = textOf(html);

        expect(text).toContain("Hugo Corretor");
        expect(text).toContain(
          "Corrigir: 11 campos de dados pessoais, 1 em andamento",
        );
        expect(text).toContain("Falta: 4 itens");
        expect(text).toContain("ver itens");
        expect(text).toContain(
          "Regime de bens: Informar o regime conforme a certidão",
        );
        // A long description is cut in the cell and whole in its tooltip
        expect(text).toContain(
          "Nacionalidade: Corrigir a nacionalidade no cadastro, pois no documento de identidade consta brasileira e no cadastro foi…",
        );
        expect(html).toContain(
          'title="Corrigir a nacionalidade no cadastro, pois no documento de identidade consta brasileira e no cadastro foi informada outra nacionalidade"',
        );
        expect(text).toContain(
          "Dados pessoais: sexo, nascimento, CPF, naturalidade, tipo de pessoa, data de casamento/união, RG, órgão expedidor, nome (em andamento)",
        );
        expect(text).toContain(
          "Falta: documento de identidade; comprovante de endereço; comprovante de endereço legível; certidão de casamento",
        );
        expect(text).not.toContain("Dados Pessoais ›");
        expect(text).toContain("Falta o comprador");
      });

      test("Says when the chat of a contract with a pendência was not read yet", async () => {
        const html = await getPage(
          "/contratos?empreendimento=Jardim+Beta&status=pending",
        );

        expect(html).toContain("Gil Corretor");
        expect(html).toContain("Chat ainda não lido.");
      });

      test("Goes back to the default list when the status in the address is unknown", async () => {
        const response = await fetch(
          `${orchestrator.origin}/contratos?empreendimento=Jardim+Beta&status=whatever`,
          await orchestrator.asOperator({ redirect: "manual" }),
        );

        expect(response.status).toBe(307);
        expect(response.headers.get("location")).toBe(
          "/contratos?empreendimento=Jardim+Beta",
        );
      });
    });

    describe("With approved contracts seen in and out of the ERP", () => {
      beforeAll(async () => {
        const readingId = await seed.insertDoneReading({
          at: "2026-12-01T16:30:00Z",
        });
        const approved = (code, signature, approval) => [
          code,
          "Residencial Alfa",
          `QD 8 LT ${code}`,
          "Ana Corretora",
          "Bia Atendente",
          "approved",
          signature,
          null,
          null,
          approval,
        ];
        await seed.insertContracts(readingId, [
          approved(201, "signed", {
            since: "2026-12-01T14:00:00Z",
            integration: "none",
          }),
          approved(202, "missing_buyer", {
            since: "2026-12-01T14:00:00Z",
            integration: "undone",
          }),
          approved(203, "missing_buyer", {
            since: "2026-12-01T14:00:00Z",
            integration: "integrated",
          }),
        ]);
      });

      test("Offers the ones out of the ERP, whatever their signatures", async () => {
        const html = await getPage("/contratos");
        const text = textOf(html);

        expect(text).toContain("Integração Todos 3 Sem integração 2 ");
        expect(html).toContain(
          'href="/contratos?status=approved&amp;integracao=missing"',
        );
        // The list opens on the missing signatures, as it always did
        expect(rowsOf(html)).toContain("QD 8 LT 203");
        expect(rowsOf(html)).not.toContain("QD 8 LT 201");
      });

      test("Lists them, saying the ones that were sent and undone", async () => {
        const html = await getPage("/contratos?integracao=missing");
        const rows = rowsOf(html);

        expect(rows).toMatch(/QD 8 LT 201 .* Assinado Sem integração/);
        expect(rows).toMatch(
          /QD 8 LT 202 .* Falta o comprador Integração desfeita/,
        );
        expect(rows).not.toContain("QD 8 LT 203");
        // The signature filters stay inside the choice
        expect(html).toContain(
          'href="/contratos?status=approved&amp;integracao=missing&amp;assinatura=signed"',
        );
      });

      test("Goes back to the default list when the filter in the address is unknown", async () => {
        const response = await fetch(
          `${orchestrator.origin}/contratos?integracao=maybe`,
          { redirect: "manual", ...(await orchestrator.asOperator()) },
        );

        expect(response.status).toBe(307);
        expect(response.headers.get("location")).toBe("/contratos");
      });
    });

    describe("While the latest reading reads the chats", () => {
      beforeAll(async () => {
        const readingId = await seed.insertDoneReading({
          at: "2026-12-01T17:00:00Z",
          chat: { total: 4, read: 1, failed: 0 },
        });
        await seed.insertContracts(readingId, [
          [
            10,
            "Residencial Alfa",
            "QD 7 LT 7",
            "Ana Corretora",
            "Bia Atendente",
            "pending",
            null,
          ],
        ]);
      });

      test("Shows how far it got", async () => {
        const html = await getPage("/contratos?status=pending");

        expect(html).toContain(
          "Lendo o chat dos contratos com pendência: 1 de 4. A lista abaixo se atualiza sozinha.",
        );
      });

      test("Leaves the progress out of the other statuses", async () => {
        const html = await getPage("/contratos?status=approved");

        expect(html).not.toContain("Lendo o chat");
      });
    });

    describe("With the contracts of more than one city", () => {
      beforeAll(async () => {
        const readingId = await seed.insertDoneReading({
          at: "2026-12-01T18:00:00Z",
        });
        await seed.insertContracts(readingId, [
          [
            31,
            "Residencial Alfa",
            "QD 1 LT 1",
            "Ana Corretora",
            "Bia Atendente",
            "approved",
            "missing_broker",
          ],
        ]);
        await seed.insertContracts(
          readingId,
          [
            [
              41,
              "Jardim Delta",
              "QD 2 LT 1",
              "Caio Corretor",
              "Edu Atendente",
              "approved",
              "missing_buyer",
            ],
            [
              42,
              "Jardim Delta",
              "QD 2 LT 2",
              "Caio Corretor",
              "Edu Atendente",
              "pending",
              null,
            ],
          ],
          { city: { code: "20", name: "Cidade Beta" } },
        );
      });

      test("Filters by city, and says the city of each development while every city shows", async () => {
        const all = await getPage("/contratos");

        expect(all).toContain('aria-label="Cidade: Todas as cidades"');
        expect(all).toContain(
          'aria-label="Empreendimento: Todos os empreendimentos"',
        );
        // Each choice with its contracts, of every status
        expect(textOf(all)).toContain(
          "Todas as cidades 3 Cidade Alfa 1 Cidade Beta 2",
        );
        expect(all).not.toContain(">Cidade</th>");
        expect(rowsOf(all)).toContain(
          "Residencial Alfa Cidade Alfa 1 contrato 31 QD 1 LT 1 Ana Corretora",
        );
        expect(rowsOf(all)).toContain(
          "Jardim Delta Cidade Beta 1 contrato 41 QD 2 LT 1 Caio Corretor",
        );
        expect(all).toContain(
          'href="/contratos?cidade=Cidade+Beta&amp;status=approved"',
        );

        const city = await getPage("/contratos?cidade=Cidade+Beta");

        expect(city).toContain('aria-label="Cidade: Cidade Beta"');
        // One development, so no list of them to choose from
        expect(city).not.toContain('aria-label="Empreendimento');
        expect(city).toContain("Posição de 01/12 às 15h00");
        expect(city).toContain(
          'href="/contratos?cidade=Cidade+Beta&amp;status=pending"',
        );
        expect(rowsOf(city)).toContain("Jardim Delta 1 contrato 41 QD 2 LT 1");
        expect(city).not.toContain("Ana Corretora");
      });

      test("Takes the city and the development to the other parts of the app", async () => {
        const html = await getPage(
          "/contratos?cidade=Cidade+Beta&empreendimento=Jardim+Delta&status=pending",
        );

        expect(html).toMatch(
          /<a(?=[^>]*aria-current="page")[^>]*href="\/contratos\?cidade=Cidade\+Beta&amp;empreendimento=Jardim\+Delta"[^>]*>Contratos</,
        );
        expect(html).toContain(
          'href="/relatorios?cidade=Cidade+Beta&amp;empreendimento=Jardim+Delta"',
        );
        expect(html).toContain('href="/?cidade=Cidade+Beta"');
        // The review bot is for administrators
        expect(html).not.toContain('href="/bot');
      });

      test("Keeps the city when the status in the address is unknown", async () => {
        const response = await fetch(
          `${orchestrator.origin}/contratos?cidade=Cidade+Beta&status=whatever`,
          await orchestrator.asOperator({ redirect: "manual" }),
        );

        expect(response.status).toBe(307);
        expect(response.headers.get("location")).toBe(
          "/contratos?cidade=Cidade+Beta",
        );
      });

      test("Shows the buttons that search the source system to whoever may", async () => {
        const html = await getPage("/contratos");

        expect(html).toContain("Verificar assinaturas");
        expect(html).toContain('aria-label="Atualizar QD 1 LT 1"');
      });
    });
  });

  describe("User limited to some cities", () => {
    async function getAs(cookie, path) {
      const response = await fetch(`${orchestrator.origin}${path}`, {
        headers: { cookie },
      });
      expect(response.status).toBe(200);
      return response.text();
    }

    test("Sees only the contracts of its cities, without the buttons that search when it may not", async () => {
      const { cookie } = await orchestrator.createAuthenticatedUser({
        cities: ["20"],
      });

      const html = await getAs(cookie, "/contratos?cidade=Cidade+Alfa");

      // A city it does not see in the address shows its own
      expect(rowsOf(html)).toContain(
        "Jardim Delta 1 contrato 41 QD 2 LT 1 Caio Corretor",
      );
      expect(textOf(html)).not.toContain("Cidade Alfa");
      expect(html).not.toContain("Ana Corretora");
      expect(html).not.toContain("Residencial Alfa");
      expect(html).not.toContain('aria-label="Cidade');
      expect(html).toContain('aria-label="Assinatura"');
      expect(html).not.toContain("Verificar assinaturas");
      expect(html).not.toContain("Atualizar");
    });

    test("Is told to ask an administrator when it sees no city", async () => {
      const { cookie } = await orchestrator.createAuthenticatedUser({
        cities: [],
      });

      const html = await getAs(cookie, "/contratos");

      expect(html).toContain(
        "Sua conta ainda não vê nenhuma cidade. Peça a um administrador para liberar as cidades que você confere.",
      );
      expect(html).not.toContain("<table");
      expect(html).not.toContain("Jardim Delta");
      // No reading of a city it does not see
      expect(html).not.toContain("Posição de");
    });
  });

  describe("Searching the list", () => {
    const pendency = {
      items: [
        {
          kind: "request",
          field: "Dados Pessoais › Estado Civil",
          description: "ANEXAR CERTIDÃO DE NASCIMENTO",
          status: "open",
          from: "reviewer",
          at: "2026-12-03T15:00:00.000Z",
        },
      ],
      automatic: null,
      last_message: null,
    };

    beforeAll(async () => {
      const readingId = await seed.insertDoneReading({
        at: "2026-12-03T18:00:00Z",
      });
      await seed.insertContracts(readingId, [
        [
          71,
          "Residencial Alfa",
          "QD 069 LT 030",
          "Ana Corretora",
          "Lúcia Atendente",
          "pending",
          null,
          pendency,
        ],
        [
          72,
          "Residencial Alfa",
          "QD 069 LT 031",
          "Bruno Corretor",
          "Bia Atendente",
          "pending",
          null,
          { ...pendency, items: [] },
        ],
        [
          73,
          "Residencial Alfa",
          "QD 069 LT 300",
          "Ana Corretora",
          "Bia Atendente",
          "pending",
          null,
          { ...pendency, items: [] },
        ],
        [
          74,
          "Residencial Alfa",
          "QD 070 LT 030",
          "Ana Corretora",
          "Bia Atendente",
          "approved",
          "missing_broker",
        ],
      ]);
    });

    test("Finds a word in any column, whatever its capitals and accents", async () => {
      const attendant = await getPage("/contratos?status=pending&busca=LUCIA");

      expect(rowsOf(attendant)).toContain("71 QD 069 LT 030");
      expect(rowsOf(attendant)).not.toContain("72 QD 069 LT 031");
      expect(rowsOf(attendant)).toContain("Residencial Alfa 1 de 3 contratos");
      expect(attendant).toMatch(
        /<input(?=[^>]*type="search")(?=[^>]*value="LUCIA")/,
      );

      // What the reviewer asked, without the accent
      const asked = await getPage("/contratos?status=pending&busca=certidao");
      expect(rowsOf(asked)).toContain("71 QD 069 LT 030");
      expect(rowsOf(asked)).not.toContain("73 QD 069 LT 300");

      // Every word must be in the row: the broker and a number of the unit
      const words = await getPage("/contratos?status=pending&busca=ana+300");
      expect(rowsOf(words)).toContain("73 QD 069 LT 300");
      expect(rowsOf(words)).not.toContain("71 QD 069 LT 030");
    });

    test("Finds no attendant for an account that may not see them, and shows none", async () => {
      // A new account starts without "Vê atendentes"
      const { cookie } = await orchestrator.createAuthenticatedUser();

      const response = await fetch(
        `${orchestrator.origin}/contratos?status=pending&busca=LUCIA`,
        { headers: { cookie } },
      );
      expect(response.status).toBe(200);

      const html = await response.text();

      expect(html).toContain("Nenhum contrato da lista tem o que foi buscado.");
      expect(html).toContain("0 de 3 contratos");

      const all = await (
        await fetch(`${orchestrator.origin}/contratos?status=pending`, {
          headers: { cookie },
        })
      ).text();

      expect(rowsOf(all)).toContain("71 QD 069 LT 030");
      expect(all).not.toContain(">Atendente</th>");
      expect(all).toContain('placeholder="Corretor, QD 12, código"');
      // Not on the screen nor in the data the page carries
      expect(all).not.toContain("Lúcia Atendente");
      expect(all).not.toContain("Bia Atendente");
    });

    test("Finds a block and lot exactly, with or without their zeros", async () => {
      const html = await getPage("/contratos?status=pending&busca=qd69+lt+30");

      expect(rowsOf(html)).toContain("71 QD 069 LT 030");
      expect(rowsOf(html)).not.toContain("QD 069 LT 300");
      expect(rowsOf(html)).not.toContain("QD 069 LT 031");
    });

    test("Keeps the search through the filters, and says when nothing has it", async () => {
      const html = await getPage("/contratos?status=pending&busca=zzz");

      expect(html).toContain("Nenhum contrato da lista tem o que foi buscado.");
      expect(html).toContain("0 de 3 contratos");
      expect(html).toContain('href="/contratos?status=approved&amp;busca=zzz"');

      const response = await fetch(
        `${orchestrator.origin}/contratos?status=whatever&busca=zzz`,
        await orchestrator.asOperator({ redirect: "manual" }),
      );
      expect(response.status).toBe(307);
      expect(response.headers.get("location")).toBe("/contratos?busca=zzz");
    });

    test("Asks for the first signature check only until a sweep finished", async () => {
      const path = "/contratos?status=pending&busca=ana";
      const firstCheck = "A primeira verificação leva uns 20 minutos";

      expect(await getPage(path)).toContain(firstCheck);

      await database.query(`
        INSERT INTO signature_sweeps (status, created_at, started_at, finished_at, reading_finished_at)
        VALUES (
          'done', now() - interval '1 hour', now() - interval '1 hour', now() - interval '50 minutes',
          '2026-12-03T18:00:00Z'
        );
      `);

      // The contracts of the list were never checked, but a sweep already ran
      const html = await getPage(path);

      expect(rowsOf(html)).toContain("Ainda não verificado");
      expect(html).not.toContain(firstCheck);
    });
  });

  describe("User who may change contracts in the source system", () => {
    beforeAll(async () => {
      const readingId = await seed.insertDoneReading({
        at: "2026-12-04T18:00:00Z",
      });
      await seed.insertContracts(readingId, [
        [
          81,
          "Residencial Alfa",
          "QD 08 LT 01",
          "Ana",
          "Bia",
          "approved",
          "not_sent",
        ],
        [
          82,
          "Residencial Alfa",
          "QD 08 LT 02",
          "Ana",
          "Bia",
          "approved",
          "missing_buyer",
        ],
        [
          83,
          "Residencial Alfa",
          "QD 08 LT 03",
          "Ana",
          "Bia",
          "approved_with_pending",
          "not_sent",
        ],
        [
          84,
          "Residencial Alfa",
          "QD 08 LT 04",
          "Ana",
          "Bia",
          "approved_with_pending",
          "missing_both",
        ],
        [
          85,
          "Residencial Alfa",
          "QD 08 LT 05",
          "Ana",
          "Bia",
          "pending",
          "not_sent",
        ],
        [86, "Residencial Alfa", "QD 08 LT 06", "Ana", null, "awaiting", null],
      ]);
      await seed.insertContracts(
        readingId,
        [
          [
            87,
            "Residencial Beta",
            "QD 09 LT 01",
            "Ana",
            null,
            "awaiting",
            null,
          ],
        ],
        { city: { code: "20", name: "Cidade Beta" } },
      );
    });

    async function getAsApprover(path) {
      const response = await fetch(
        `${orchestrator.origin}${path}`,
        await orchestrator.asApprover(),
      );
      expect(response.status).toBe(200);
      return response.text();
    }

    test("Has the menu of actions next to each contract, on its way or approved", async () => {
      for (const [status, units] of [
        ["approved&assinatura=all", ["QD 08 LT 01", "QD 08 LT 02"]],
        [
          "approved_with_pending&assinatura=all",
          ["QD 08 LT 03", "QD 08 LT 04"],
        ],
        ["pending&assinatura=all", ["QD 08 LT 05"]],
      ]) {
        const html = await getAsApprover(`/contratos?status=${status}`);

        for (const unit of units) {
          expect(html).toContain(`aria-label="Ações: ${unit}"`);
        }
        // The old column of buttons is gone: the actions are in the menu
        expect(html).not.toContain("No sistema de origem");
        expect(html).not.toContain("Coletar assinatura");
      }
    });

    test("Shows no menu to whoever may not, administrators included", async () => {
      for (const as of [
        orchestrator.asOperator,
        orchestrator.asAdministrator,
      ]) {
        const response = await fetch(
          `${orchestrator.origin}/contratos?status=approved_with_pending&assinatura=all`,
          await as(),
        );
        const html = await response.text();

        expect(html).toContain("QD 08 LT 03");
        expect(html).not.toContain('aria-label="Ações: ');
      }
    });

    test("Has the Distribuir button over the contracts awaiting review, of one city or of all", async () => {
      for (const path of [
        "/contratos?cidade=Cidade+Alfa&status=awaiting",
        "/contratos?status=awaiting",
      ]) {
        const html = await getAsApprover(path);

        expect(html).toContain("QD 08 LT 06");
        expect(html).toContain(">Distribuir</button>");
      }
    });

    test("Has no Distribuir button in another status", async () => {
      const html = await getAsApprover(
        "/contratos?cidade=Cidade+Alfa&status=pending&assinatura=all",
      );

      expect(html).toContain("Contratos");
      expect(html).not.toContain(">Distribuir</button>");
    });

    test("Shows no Distribuir button to whoever may not change contracts or does not see the attendants", async () => {
      const { cookie } = await orchestrator.createAuthenticatedUser({
        username: "aprovasemver",
        features: authorization.features.write,
      });

      for (const options of [
        await orchestrator.asOperator(),
        await orchestrator.asAdministrator(),
        { headers: { cookie } },
      ]) {
        const response = await fetch(
          `${orchestrator.origin}/contratos?cidade=Cidade+Alfa&status=awaiting`,
          options,
        );
        const html = await response.text();

        expect(html).toContain("QD 08 LT 06");
        expect(html).not.toContain(">Distribuir</button>");
      }
    });
  });

  describe("With contracts in the review queue", () => {
    beforeAll(async () => {
      const readingId = await seed.insertDoneReading({
        at: "2026-12-18T06:10:00Z",
      });
      await seed.insertContracts(
        readingId,
        [
          [771, "Residencial Alfa", "QD 71 LT 1", "Ana", null, "awaiting"],
          [772, "Residencial Alfa", "QD 72 LT 1", "Ana", "Bia", "in_review"],
          [773, "Residencial Alfa", "QD 73 LT 1", "Ana", "Bia", "pending"],
        ],
        { sentAt: new Date(Date.now() - 3 * 86_400_000).toISOString() },
      );
    });

    test("Shows how many days each contract has waited, and the button that reads only the queue", async () => {
      for (const status of ["awaiting", "in_review"]) {
        const html = await getPage(`/contratos?status=${status}`);

        expect(html).toContain(">Espera</th>");
        expect(textOf(html)).toContain("3 dias");
        expect(html).toContain(">Atualizar fila</button>");
        expect(textOf(html)).toContain("Posição de 18/12 às 03h10");
        expect(textOf(html)).not.toContain("fila de");
      }

      const pending = await getPage("/contratos?status=pending");
      expect(pending).not.toContain(">Espera</th>");
      expect(pending).not.toContain(">Atualizar fila</button>");
    });

    test("Gives the time of the queue apart from the time of the whole reading", async () => {
      await database.query(`
        INSERT INTO review_queue_refreshes (status, started_at, cities)
        VALUES (
          'done', '2026-12-18T17:32:00Z',
          '[{"code": "10", "status": "done", "read_at": "2026-12-18T17:32:00.000Z", "awaiting": 1, "in_review": 1}]'
        );
      `);

      expect(textOf(await getPage("/contratos?status=awaiting"))).toContain(
        "Posição de 18/12 às 03h10 · fila de 18/12 às 14h32",
      );
      expect(textOf(await getPage("/contratos?status=pending"))).not.toContain(
        "fila de",
      );
    });

    test("Says who had a contract that came back to the queue", async () => {
      expect(await getPage("/contratos?status=awaiting")).not.toContain(
        "estava com",
      );
      await database.query(
        "UPDATE contracts SET returned_from = 'Paula Conferente' WHERE status = 'awaiting';",
      );

      expect(await getPage("/contratos?status=awaiting")).toContain(
        "estava com Paula Conferente",
      );
      // And the search finds it by the name
      expect(await getPage("/contratos?status=awaiting&busca=paula")).toContain(
        "QD 71 LT 1",
      );
    });

    test("Shows no button to whoever may not search", async () => {
      const { cookie } = await orchestrator.createAuthenticatedUser();
      const response = await fetch(
        `${orchestrator.origin}/contratos?status=awaiting`,
        { headers: { cookie } },
      );
      const html = await response.text();

      expect(html).toContain("QD 71 LT 1");
      expect(html).not.toContain(">Atualizar fila</button>");
    });

    test("Keeps the button when the queue is empty", async () => {
      await seed.insertDoneReading({ at: "2026-12-18T18:00:00Z" });
      const html = await getPage("/contratos?status=awaiting");

      expect(html).toContain("Nenhum contrato neste filtro.");
      expect(html).toContain(">Atualizar fila</button>");
    });
  });

  describe("After a reading of the launch round", () => {
    test("Gives the position of each city: the one it read now, and the other as the reading before", async () => {
      const BETA = { code: "20", name: "Cidade Beta" };
      const readingId = await seed.insertDoneReading({
        at: "2026-12-20T13:30:00Z",
        onlyCities: ["20"],
        cities: [
          { code: "10", name: "Cidade Alfa", readAt: "2026-12-20T06:05:00Z" },
          BETA,
        ],
      });
      await seed.insertContracts(readingId, [
        [
          91,
          "Residencial Alfa",
          "QD 91 LT 1",
          "Ana Corretora",
          null,
          "pending",
        ],
      ]);
      await seed.insertContracts(
        readingId,
        [[92, "Jardim Delta", "QD 92 LT 1", "Caio Corretor", null, "pending"]],
        { city: BETA },
      );

      const beta = textOf(
        await getPage("/contratos?cidade=Cidade+Beta&status=pending"),
      );
      const alfa = textOf(
        await getPage("/contratos?cidade=Cidade+Alfa&status=pending"),
      );
      const both = textOf(await getPage("/contratos?status=pending"));

      expect(beta).toContain("Posição de 20/12 às 10h30");
      expect(alfa).toContain("Posição de 20/12 às 03h05");
      // Of both cities, the oldest time
      expect(both).toContain("Posição de 20/12 às 03h05");
      expect(beta).toContain("QD 92 LT 1");
      expect(alfa).toContain("QD 91 LT 1");
    });
  });
});
