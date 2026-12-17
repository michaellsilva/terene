import orchestrator from "#tests/orchestrator.js";

beforeAll(async () => {
  await orchestrator.waitForAllServices();
  await orchestrator.clearDatabase();
  await orchestrator.runPendingMigrations();
  await orchestrator.deleteAllEmails();
});

// Everything a new person does, in order, through the routes the screens call
describe("Use case: registration flow", () => {
  const credentials = {
    email: "nova.pessoa@example.com",
    password: "senha-da-nova-1",
  };
  let activationLink;
  let sessionCookie;

  function postJson(url, body, headers = {}) {
    return fetch(`${orchestrator.origin}${url}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  }

  async function takeActivationLink() {
    const email = await orchestrator.getLastEmail();
    expect(email.to).toEqual([credentials.email]);
    expect(email.subject).toBe("Ative sua conta no Terene");
    await orchestrator.deleteAllEmails();

    return email.text.match(
      new RegExp(
        `^${RegExp.escape(orchestrator.origin)}/cadastro/ativar/\\S+$`,
        "m",
      ),
    )[0];
  }

  test("Create the account", async () => {
    const response = await postJson("/api/v1/users", {
      username: "nova.pessoa",
      ...credentials,
    });
    expect(response.status).toBe(201);

    const responseBody = await response.json();

    expect(responseBody.features).toEqual(["read:activation_token"]);
  });

  test("Receive the activation email", async () => {
    activationLink = await takeActivationLink();
    expect(activationLink).toMatch(/\/cadastro\/ativar\/[0-9a-f-]{36}$/);
  });

  test("Log in before activating: refused, with a new link", async () => {
    const response = await postJson("/api/v1/sessions", credentials);
    expect(response.status).toBe(403);
    expect(response.headers.get("set-cookie")).toBeNull();

    const newLink = await takeActivationLink();
    expect(newLink).not.toBe(activationLink);
  });

  test("Open the link of the first email and activate with the password", async () => {
    const page = await fetch(activationLink);
    expect(page.status).toBe(200);

    const tokenId = activationLink.split("/").at(-1);
    const response = await fetch(
      `${orchestrator.origin}/api/v1/activations/${tokenId}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: credentials.password }),
      },
    );
    expect(response.status).toBe(200);

    const responseBody = await response.json();

    expect(responseBody.used_at).not.toBeNull();
  });

  test("Log in", async () => {
    const response = await postJson("/api/v1/sessions", credentials);
    expect(response.status).toBe(201);

    sessionCookie = response.headers.get("set-cookie").split(";")[0];
  });

  test("See their own account", async () => {
    const response = await fetch(`${orchestrator.origin}/api/v1/user`, {
      headers: { cookie: sessionCookie },
    });
    expect(response.status).toBe(200);

    const responseBody = await response.json();

    expect(responseBody.username).toBe("nova.pessoa");
    expect(responseBody.email).toBe(credentials.email);
    expect(responseBody.features).toContain("read:contract");
    expect(responseBody.features).not.toContain("read:activation_token");
  });

  test("Open the contracts screen", async () => {
    const response = await fetch(
      `${orchestrator.origin}/contratos?status=pending`,
      { headers: { cookie: sessionCookie }, redirect: "manual" },
    );
    expect(response.status).toBe(200);

    const html = await response.text();

    expect(html).toMatch(
      /Conectado como <\/span><strong>nova\.pessoa<\/strong>/,
    );
  });

  test("Log out", async () => {
    const response = await fetch(`${orchestrator.origin}/api/v1/sessions`, {
      method: "DELETE",
      headers: { cookie: sessionCookie },
    });
    expect(response.status).toBe(200);
  });

  test("The screens ask for the login again", async () => {
    const response = await fetch(
      `${orchestrator.origin}/contratos?status=pending`,
      { headers: { cookie: sessionCookie }, redirect: "manual" },
    );

    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      "/login?next=%2Fcontratos%3Fstatus%3Dpending",
    );
  });
});
