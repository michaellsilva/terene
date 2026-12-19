import orchestrator from "#tests/orchestrator.js";
import seed from "#tests/seed.js";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
});

async function getPage(as) {
  const response = await fetch(
    `${orchestrator.origin}/usuarios`,
    await as({ redirect: "manual" }),
  );
  expect(response.status).toBe(200);
  return response.text();
}

// A checkbox and its label, whatever the order of its attributes
function checkbox(label, { checked = false, disabled = false } = {}) {
  const has = (attribute, on) =>
    on ? `(?=[^>]*${attribute}="")` : `(?![^>]*${attribute}="")`;

  return new RegExp(
    `<input type="checkbox"${has("checked", checked)}${has("disabled", disabled)}[^>]*/>${label}`,
  );
}

// The row of one account in the table
function rowOf(html, username) {
  return html
    .split("<tr")
    .slice(1)
    .find((row) => row.includes(`>${username}<`))
    ?.split("</tr>")[0];
}

describe("GET /usuarios", () => {
  describe("Anonymous user", () => {
    test("Goes to the login, and back here after it", async () => {
      const response = await fetch(`${orchestrator.origin}/usuarios`, {
        redirect: "manual",
      });

      expect(response.status).toBe(307);
      expect(response.headers.get("location")).toBe("/login?next=%2Fusuarios");
    });
  });

  describe("Default user", () => {
    test("Sees that the account may not open the screen, and no link to it", async () => {
      const html = await getPage(orchestrator.asOperator);

      expect(html).toContain(
        "Sua conta não tem permissão para ver esta tela. Peça a um administrador.",
      );
      expect(html).not.toContain("<table");
      expect(html).not.toContain('href="/usuarios"');
    });
  });

  describe("Admin user", () => {
    test("Before any reading, only every city can be given", async () => {
      const html = await getPage(orchestrator.asAdministrator);

      expect(html).toContain(
        "As cidades aparecem aqui depois da primeira leitura completa.",
      );
    });

    test("Lists the accounts with their cities, whether they may search and whether they see the attendants", async () => {
      await seed.insertDoneReading({
        cities: [seed.CITY, { code: "20", name: "Cidade Beta" }],
      });
      await orchestrator.createUser({ username: "zeca.pendente" });
      await orchestrator.createAuthenticatedUser({
        username: "Bruna",
        cities: ["20", "99"],
      });

      const html = await getPage(orchestrator.asAdministrator);

      expect(html).toContain('href="/usuarios"');
      expect(html).toContain("4 contas · 1 esperando ativação");
      expect(html).not.toContain("As cidades aparecem aqui");

      // Every city: all of them checked, one by one locked under "Todas"
      const operator = rowOf(html, "operador");
      expect(operator).toContain("operador@example.com");
      expect(operator).toContain(">Ativada<");
      expect(operator).toMatch(checkbox("Todas", { checked: true }));
      expect(operator).toMatch(
        checkbox("Cidade Alfa", { checked: true, disabled: true }),
      );
      expect(operator).toMatch(
        checkbox("<span[^>]*>operador pode buscar", { checked: true }),
      );
      expect(operator).toMatch(
        checkbox("<span[^>]*>operador vê atendentes", { checked: true }),
      );
      // The column's name next to each box, for the card of a phone; the box keeps its own name
      expect(operator).toMatch(
        /operador pode buscar<\/span><span[^>]*aria-hidden="true"[^>]*>Pode buscar</,
      );
      expect(operator).toMatch(
        /operador vê atendentes<\/span><span[^>]*aria-hidden="true"[^>]*>Vê atendentes</,
      );

      // Some cities, one of them no longer read, and no search
      const limited = rowOf(html, "Bruna");
      expect(limited).toMatch(checkbox("Todas"));
      expect(limited).toMatch(checkbox("Cidade Alfa"));
      expect(limited).toMatch(checkbox("Cidade Beta", { checked: true }));
      expect(limited).toMatch(checkbox("Cidade 99", { checked: true }));
      expect(limited).toMatch(checkbox("<span[^>]*>Bruna pode buscar"));
      // A new account starts without the attendants
      expect(limited).toMatch(checkbox("<span[^>]*>Bruna vê atendentes"));

      const pending = rowOf(html, "zeca.pendente");
      expect(pending).toContain(">Esperando ativação<");

      const administrator = rowOf(html, "administrador");
      expect(administrator).toContain(">Administrador<");
      expect(administrator).toContain("(você)");
      // An administrator always sees them
      expect(administrator).toMatch(
        checkbox("<span[^>]*>administrador vê atendentes", {
          checked: true,
          disabled: true,
        }),
      );
    });
  });
});
