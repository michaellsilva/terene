import "#infra/env.js";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { parseArgs } from "node:util";
import sheets from "#infra/sheets.js";

// Lets the Terene edit spreadsheets as the person who runs this, done once on the machine that runs the
// worker. Google's page asks for the permission; the answer comes back to a server on 127.0.0.1 that
// lives only until then. The refresh token goes to .env.local, never to the screen or a log.
//
// npm run sheets:authorize [-- --client <file>] [--save-to <file>] [--no-browser]
//
// The OAuth client is a "Desktop app" client from Google Cloud. Its JSON is read from --client, else
// from GOOGLE_SHEETS_CLIENT_ID and GOOGLE_SHEETS_CLIENT_SECRET, else from docs/google-oauth-client.json.

const DEFAULT_CLIENT_FILE = "docs/google-oauth-client.json";
const WAIT_LIMIT_MS = 5 * 60_000;
// What Google's tokens and client ids are made of, so they go into the .env file without quotes
const ENV_SAFE = /^[\w.~+/=-]+$/;

const { values: options } = parseArgs({
  options: {
    client: { type: "string" },
    "save-to": { type: "string", default: ".env.local" },
    "no-browser": { type: "boolean", default: false },
  },
});

try {
  await authorize();
} catch (error) {
  console.error(`\n${error.message}`);
  process.exitCode = 1;
}

async function authorize() {
  const client = await loadClient();
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const expectedState = randomBytes(16).toString("base64url");

  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const redirectUri = `http://127.0.0.1:${server.address().port}`;

  const authorizationUrl = new URL(sheets.urls().authorization);
  authorizationUrl.search = new URLSearchParams({
    client_id: client.id,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: sheets.SCOPE,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: expectedState,
    access_type: "offline",
    prompt: "consent",
  }).toString();

  console.log(
    "Abra este endereço, entre com a conta que edita a planilha e permita o acesso:\n",
  );
  console.log(authorizationUrl.href);
  console.log("\nEsperando a resposta do Google (até 5 minutos)…");

  if (!options["no-browser"]) {
    openBrowser(authorizationUrl.href);
  }

  try {
    const code = await waitForCode(server, expectedState);
    const tokens = await exchangeCode({ client, code, verifier, redirectUri });

    await saveSettings({
      GOOGLE_SHEETS_CLIENT_ID: client.id,
      GOOGLE_SHEETS_CLIENT_SECRET: client.secret,
      GOOGLE_SHEETS_REFRESH_TOKEN: tokens.refresh_token,
    });

    console.log(
      `\nAutorização salva em ${options["save-to"]} (GOOGLE_SHEETS_CLIENT_ID, GOOGLE_SHEETS_CLIENT_SECRET e GOOGLE_SHEETS_REFRESH_TOKEN).`,
    );
    await checkSpreadsheet(tokens.access_token);
    console.log(
      "Reinicie o npm run dev para o worker usar a autorização nova.",
    );
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

async function loadClient() {
  if (
    !options.client &&
    process.env.GOOGLE_SHEETS_CLIENT_ID &&
    process.env.GOOGLE_SHEETS_CLIENT_SECRET
  ) {
    return checkClient({
      id: process.env.GOOGLE_SHEETS_CLIENT_ID,
      secret: process.env.GOOGLE_SHEETS_CLIENT_SECRET,
    });
  }

  const file = options.client ?? DEFAULT_CLIENT_FILE;
  let parsed;

  try {
    parsed = JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    throw new Error(
      error.code === "ENOENT"
        ? `Não achei o cliente OAuth em ${file}. Baixe o JSON do cliente "App para computador" no Google Cloud e salve nesse caminho, ou passe outro com --client.`
        : `O arquivo ${file} não é um JSON de cliente OAuth do Google.`,
      { cause: error },
    );
  }

  if (!parsed?.installed) {
    throw new Error(
      `O cliente em ${file} não é do tipo "App para computador" (Desktop app). Crie um cliente desse tipo no Google Cloud.`,
    );
  }

  return checkClient({
    id: parsed.installed.client_id,
    secret: parsed.installed.client_secret,
  });
}

function checkClient(client) {
  if (!ENV_SAFE.test(client.id ?? "") || !ENV_SAFE.test(client.secret ?? "")) {
    throw new Error(
      "O cliente OAuth não tem client_id e client_secret no formato do Google.",
    );
  }

  return client;
}

// Answers the browser and resolves with the code, or rejects when the person refuses or time runs out
function waitForCode(server, expectedState) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new Error(
          "O Google não respondeu em 5 minutos. Rode npm run sheets:authorize de novo.",
        ),
      );
    }, WAIT_LIMIT_MS);

    server.on("request", (request, response) => {
      const url = new URL(request.url, "http://127.0.0.1");

      if (url.pathname !== "/") {
        response.writeHead(404).end();
        return;
      }

      // Anything without the state this run sent did not come from its authorization
      if (url.searchParams.get("state") !== expectedState) {
        page(response, 400, "Esta resposta não é desta autorização.");
        return;
      }

      clearTimeout(timer);

      if (url.searchParams.get("error")) {
        page(
          response,
          200,
          "A autorização foi recusada. Nada foi salvo; pode fechar esta aba.",
        );
        reject(
          new Error(
            `A autorização foi recusada no Google (${url.searchParams.get("error")}). Nada foi salvo.`,
          ),
        );
        return;
      }

      page(
        response,
        200,
        "Pronto. O Terene recebeu a autorização; pode fechar esta aba e voltar ao terminal.",
      );
      resolve(url.searchParams.get("code"));
    });
  });
}

async function exchangeCode({ client, code, verifier, redirectUri }) {
  const response = await fetch(sheets.urls().token, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: client.id,
      client_secret: client.secret,
      code,
      code_verifier: verifier,
      grant_type: "authorization_code",
      redirect_uri: redirectUri,
    }).toString(),
    signal: AbortSignal.timeout(60_000),
  });
  const body = await response.json().catch(() => null);

  if (!response.ok) {
    // Only Google's error code: the rest of the answer may carry tokens
    throw new Error(
      `O Google recusou a troca do código (${body?.error ?? `HTTP ${response.status}`}). Rode npm run sheets:authorize de novo.`,
    );
  }

  if (!ENV_SAFE.test(body?.refresh_token ?? "")) {
    throw new Error(
      "O Google não devolveu um refresh token. Remova o acesso do Terene em myaccount.google.com/connections e rode npm run sheets:authorize de novo.",
    );
  }

  if (
    !String(body.scope ?? "")
      .split(" ")
      .includes(sheets.SCOPE)
  ) {
    throw new Error(
      "A permissão de editar planilhas não foi marcada na tela do Google. Rode npm run sheets:authorize de novo e marque essa permissão.",
    );
  }

  return body;
}

// Replaces the lines of these settings in the .env file, keeping every other line as it was
async function saveSettings(settings) {
  const file = options["save-to"];
  let lines = [];

  try {
    lines = (await readFile(file, "utf8")).split("\n");
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error;
    }
  }

  if (lines.at(-1) === "") {
    lines.pop();
  }

  for (const [name, value] of Object.entries(settings)) {
    const line = `${name}=${value}`;
    const index = lines.findIndex((current) =>
      new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=`).test(current),
    );

    if (index === -1) {
      lines.push(line);
    } else {
      lines[index] = line;
    }
  }

  await writeFile(file, `${lines.join("\n")}\n`, { mode: 0o600 });
  // The mode above counts only when the file is new
  await chmod(file, 0o600);
}

// Opens the spreadsheet of REVIEW_SHEET_ID with the new access, when it is set
async function checkSpreadsheet(accessToken) {
  const spreadsheetId = process.env.REVIEW_SHEET_ID;

  if (!spreadsheetId) {
    console.log(
      "REVIEW_SHEET_ID ainda não está no .env.local: preencha para o worker saber qual planilha abrir.",
    );
    return;
  }

  const url = new URL(
    `/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}`,
    sheets.urls().api,
  );
  url.searchParams.set("fields", "properties.title");

  try {
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(60_000),
    });

    if (response.ok) {
      const body = await response.json();
      console.log(
        `A conta autorizada abre a planilha "${body.properties?.title}".`,
      );
      return;
    }

    console.log(
      response.status === 403
        ? "Atenção: a conta autorizada não tem acesso à planilha de REVIEW_SHEET_ID, ou a Google Sheets API está desligada no projeto do cliente OAuth."
        : `Atenção: a planilha de REVIEW_SHEET_ID não abriu (HTTP ${response.status}).`,
    );
  } catch {
    console.log("Atenção: não deu para abrir a planilha agora.");
  }
}

function openBrowser(url) {
  const [command, ...args] =
    process.platform === "darwin"
      ? ["open", url]
      : process.platform === "win32"
        ? ["cmd", "/c", "start", "", url]
        : ["xdg-open", url];

  try {
    const child = spawn(command, args, { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
  } catch {
    // The address is on the screen to open by hand
  }
}

function page(response, status, message) {
  response.writeHead(status, { "content-type": "text/html; charset=utf-8" });
  response.end(
    `<!doctype html><html lang="pt-BR"><meta charset="utf-8"><title>Terene</title><body style="font-family:system-ui,sans-serif;margin:48px"><p>${message}</p></body></html>`,
  );
}
