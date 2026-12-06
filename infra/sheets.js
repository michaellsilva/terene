import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { ServiceError, SheetError } from "#infra/errors.js";

// Client for the review spreadsheet in Google Sheets. It acts as the person who authorized it once with
// `npm run sheets:authorize`, which keeps a refresh token in .env.local. It reads the table on the
// review tab, appends rows to the end of that table and rewrites a tab of its own. Nothing here changes
// or deletes a row that is already in the table.

const REQUEST_TIMEOUT_MS = 60_000;
const ATTEMPTS = 3;
const RETRY_DELAY_MS = 1_000;
// Answers after which Google asks clients to try again
const BUSY_STATUSES = new Set([429, 500, 502, 503, 504]);

const SCOPE = "https://www.googleapis.com/auth/spreadsheets";
// Empreendimento, Vendedor, Identificador and Cliente: the only columns the Terene writes
const COLUMN_COUNT = 4;

const REQUIRED_SETTINGS = [
  "GOOGLE_SHEETS_CLIENT_ID",
  "GOOGLE_SHEETS_CLIENT_SECRET",
  "GOOGLE_SHEETS_REFRESH_TOKEN",
  "REVIEW_SHEET_ID",
  "REVIEW_SHEET_TAB",
  "REVIEW_SHEET_DEVELOPMENT",
];

const tokenSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().positive(),
});

// Google's addresses, which the tests point at a local fake
function urls() {
  return {
    authorization:
      process.env.GOOGLE_SHEETS_AUTH_URL ||
      "https://accounts.google.com/o/oauth2/v2/auth",
    token:
      process.env.GOOGLE_SHEETS_TOKEN_URL ||
      "https://oauth2.googleapis.com/token",
    api: process.env.GOOGLE_SHEETS_API_URL || "https://sheets.googleapis.com",
  };
}

// What the screens may show about the configuration: never the ids or the tokens
function settings() {
  const missing = REQUIRED_SETTINGS.filter((name) => !process.env[name]);

  return {
    configured: missing.length === 0,
    missing,
    tab: process.env.REVIEW_SHEET_TAB || null,
    development: process.env.REVIEW_SHEET_DEVELOPMENT || null,
  };
}

function loadConfiguration() {
  const { missing } = settings();

  if (missing.length > 0) {
    throw new SheetError({
      message: "O acesso à planilha não está configurado.",
      action: `Preencha ${listNames(missing)} no .env.local e reinicie o worker.`,
    });
  }

  const endpoints = urls();

  if (
    process.env.NODE_ENV === "production" &&
    [endpoints.token, endpoints.api].some(
      (url) => new URL(url).protocol !== "https:",
    )
  ) {
    throw new SheetError({
      message: "Os endereços do Google precisam usar HTTPS.",
      action: "Corrija GOOGLE_SHEETS_TOKEN_URL e GOOGLE_SHEETS_API_URL.",
    });
  }

  return {
    clientId: process.env.GOOGLE_SHEETS_CLIENT_ID,
    clientSecret: process.env.GOOGLE_SHEETS_CLIENT_SECRET,
    refreshToken: process.env.GOOGLE_SHEETS_REFRESH_TOKEN,
    tokenUrl: endpoints.token,
    apiUrl: endpoints.api,
    spreadsheetId: process.env.REVIEW_SHEET_ID,
    tab: process.env.REVIEW_SHEET_TAB,
    development: process.env.REVIEW_SHEET_DEVELOPMENT,
  };
}

// Gets an access token and returns the calls the review sheet needs
async function connect() {
  const config = loadConfiguration();
  const spreadsheetPath = `/v4/spreadsheets/${encodeURIComponent(config.spreadsheetId)}`;
  let token = await fetchAccessToken(config);

  async function api(method, path, { query, body, repeatable = true } = {}) {
    const url = new URL(path, config.apiUrl);

    for (const [name, value] of Object.entries(query ?? {})) {
      url.searchParams.set(name, value);
    }

    for (let renewed = false; ; renewed = true) {
      if (Date.now() >= token.expiresAt) {
        token = await fetchAccessToken(config);
      }

      const answer = await send(
        url,
        {
          method,
          headers: {
            authorization: `Bearer ${token.value}`,
            ...(body ? { "content-type": "application/json" } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
        },
        { repeatable },
      );

      // A token that expired early is refused before Google does anything, so trying again is safe
      if (answer.status === 401 && !renewed) {
        token = await fetchAccessToken(config);
        continue;
      }

      if (answer.status >= 200 && answer.status < 300) {
        return parseJson(answer.text) ?? {};
      }

      throw apiError(answer);
    }
  }

  // The table on the review tab, header row included, with every cell as text
  async function readTable() {
    const spreadsheet = await api("GET", spreadsheetPath, {
      query: {
        fields:
          "properties.title,sheets(properties(sheetId,title),tables(tableId,range))",
      },
    });
    const sheet = spreadsheet.sheets?.find(
      (candidate) => candidate.properties?.title === config.tab,
    );

    if (!sheet) {
      throw new SheetError({
        message: `A aba "${config.tab}" não existe na planilha.`,
        action: "Confira REVIEW_SHEET_TAB no .env.local.",
      });
    }

    const table = sheet.tables?.find(
      (candidate) =>
        (candidate.range?.startRowIndex ?? 0) === 0 &&
        (candidate.range?.startColumnIndex ?? 0) === 0,
    );

    if (!table) {
      throw new SheetError({
        message: `A aba "${config.tab}" não tem uma tabela que comece em A1.`,
        action:
          "Na planilha, selecione os dados da aba e use Formatar › Converter em tabela.",
      });
    }

    const width = table.range.endColumnIndex ?? 0;
    const height = table.range.endRowIndex ?? 0;

    if (width < COLUMN_COUNT || height < 1) {
      throw new SheetError({
        message: `A tabela da aba "${config.tab}" tem menos colunas que o esperado.`,
        action:
          "Confira se a tabela começa pelas colunas Empreendimento, Vendedor, Identificador e Cliente.",
      });
    }

    const range = `${quote(config.tab)}!A1:${columnName(width - 1)}${height}`;
    const answer = await api(
      "GET",
      `${spreadsheetPath}/values/${encodeURIComponent(range)}`,
      {
        query: { majorDimension: "ROWS", valueRenderOption: "FORMATTED_VALUE" },
      },
    );
    // Google leaves out empty cells at the end of a row and empty rows at the end of the range
    const values = answer.values ?? [];
    const cellsOf = (index) =>
      Array.from({ length: width }, (_, column) =>
        clean(values[index]?.[column]),
      );

    // Google leaves out fields that are zero, like the id of a spreadsheet's first tab
    return {
      title: spreadsheet.properties?.title ?? null,
      sheetId: sheet.properties.sheetId ?? 0,
      tableId: table.tableId,
      header: cellsOf(0),
      rows: Array.from({ length: height - 1 }, (_, index) => ({
        row: index + 2,
        cells: cellsOf(index + 1),
      })),
    };
  }

  // Google puts the rows in the first free rows at the end of the table and grows it when they run out
  async function appendRows(table, rows) {
    if (rows.length === 0) {
      return;
    }

    try {
      await api("POST", `${spreadsheetPath}:batchUpdate`, {
        // Google may have appended before failing to answer, so this call is never repeated by itself
        repeatable: false,
        body: {
          requests: [
            {
              appendCells: {
                sheetId: table.sheetId,
                tableId: table.tableId,
                rows: rows.map((values) => ({
                  values: values.map((value) => ({
                    userEnteredValue: { stringValue: value },
                  })),
                })),
                fields: "userEnteredValue",
              },
            },
          ],
        },
      });
    } catch (error) {
      if (error instanceof ServiceError) {
        throw new SheetError({
          cause: error,
          message:
            "A gravação na planilha não terminou: o Google não confirmou.",
          action:
            "Confira o fim da tabela. Ao gravar de novo, o Terene só acrescenta o que ainda faltar.",
        });
      }

      throw error;
    }
  }

  // Replaces the content of a tab that belongs to the Terene, creating it the first time
  async function writeTab(title, values) {
    const spreadsheet = await api("GET", spreadsheetPath, {
      query: { fields: "sheets.properties(sheetId,title,gridProperties)" },
    });
    const existing = spreadsheet.sheets?.find(
      (sheet) => sheet.properties?.title === title,
    )?.properties;

    if (!existing) {
      await api("POST", `${spreadsheetPath}:batchUpdate`, {
        repeatable: false,
        body: {
          requests: [
            {
              addSheet: {
                properties: {
                  title,
                  gridProperties: {
                    rowCount: Math.max(1000, values.length),
                    frozenRowCount: 1,
                  },
                },
              },
            },
          ],
        },
      });
    } else if ((existing.gridProperties?.rowCount ?? 0) < values.length) {
      await api("POST", `${spreadsheetPath}:batchUpdate`, {
        repeatable: false,
        body: {
          requests: [
            {
              appendDimension: {
                sheetId: existing.sheetId ?? 0,
                dimension: "ROWS",
                length: values.length - existing.gridProperties.rowCount,
              },
            },
          ],
        },
      });
    }

    await api(
      "POST",
      `${spreadsheetPath}/values/${encodeURIComponent(quote(title))}:clear`,
    );

    const width = Math.max(...values.map((row) => row.length));
    const range = `${quote(title)}!A1:${columnName(width - 1)}${values.length}`;
    await api("PUT", `${spreadsheetPath}/values/${encodeURIComponent(range)}`, {
      query: { valueInputOption: "RAW" },
      body: { majorDimension: "ROWS", values },
    });
  }

  return {
    development: config.development,
    tab: config.tab,
    readTable,
    appendRows,
    writeTab,
  };
}

async function fetchAccessToken(config) {
  const answer = await send(
    config.tokenUrl,
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        refresh_token: config.refreshToken,
        grant_type: "refresh_token",
      }).toString(),
    },
    { repeatable: true },
  );

  if (answer.status !== 200) {
    throw tokenError(answer);
  }

  const parsed = tokenSchema.safeParse(parseJson(answer.text));

  if (!parsed.success) {
    throw new SheetError({
      message:
        "O Google respondeu à renovação do acesso num formato inesperado.",
    });
  }

  return {
    value: parsed.data.access_token,
    // A minute early, so a token never expires halfway through a call
    expiresAt: Date.now() + (parsed.data.expires_in - 60) * 1000,
  };
}

function tokenError(answer) {
  const code = parseJson(answer.text)?.error;

  if (code === "invalid_grant") {
    return new SheetError({
      message: "A autorização do Google venceu ou foi revogada.",
      action: "Rode npm run sheets:authorize de novo e reinicie o worker.",
    });
  }

  if (code === "invalid_client" || code === "unauthorized_client") {
    return new SheetError({
      message: "O Google recusou o cliente OAuth do Terene.",
      action:
        "Confira GOOGLE_SHEETS_CLIENT_ID e GOOGLE_SHEETS_CLIENT_SECRET no .env.local.",
    });
  }

  if (BUSY_STATUSES.has(answer.status)) {
    return new ServiceError({ message: "O Google Sheets não respondeu." });
  }

  return new SheetError({
    message: `O Google recusou a renovação do acesso (HTTP ${answer.status}).`,
  });
}

// Maps Google's answer to a message of our own: Google's text may quote the spreadsheet
function apiError(answer) {
  const error = parseJson(answer.text)?.error ?? {};

  if (answer.status === 401) {
    return new SheetError({
      message: "O Google recusou o acesso à planilha.",
      action: "Rode npm run sheets:authorize de novo e reinicie o worker.",
    });
  }

  if (
    answer.status === 403 &&
    JSON.stringify(error.details ?? []).includes("SERVICE_DISABLED")
  ) {
    return new SheetError({
      message:
        "A Google Sheets API não está ligada no projeto do Google Cloud do Terene.",
      action:
        "Ligue a Google Sheets API no projeto do cliente OAuth e tente de novo.",
    });
  }

  if (answer.status === 403) {
    return new SheetError({
      message: "A conta autorizada não tem permissão para editar a planilha.",
      action:
        "Rode npm run sheets:authorize com a conta que edita a planilha de REVIEW_SHEET_ID.",
    });
  }

  if (answer.status === 404) {
    return new SheetError({
      message: "A planilha não foi encontrada.",
      action: "Confira REVIEW_SHEET_ID no .env.local.",
    });
  }

  if (answer.status === 429) {
    return new SheetError({
      message: "O Google limitou as consultas à planilha.",
      action: "Espere um minuto e tente de novo.",
    });
  }

  if (answer.status >= 500) {
    return new ServiceError({ message: "O Google Sheets não respondeu." });
  }

  const reason = typeof error.status === "string" ? `, ${error.status}` : "";

  return new SheetError({
    message: `O Google recusou a operação na planilha (HTTP ${answer.status}${reason}).`,
  });
}

// One call with a time limit. A call that is safe to repeat is tried again after a network failure or a
// busy answer; the others fail at once.
async function send(url, init, { repeatable }) {
  for (let attempt = 1; ; attempt++) {
    let response;

    try {
      response = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      if (!isNetworkFailure(error)) {
        throw error;
      }

      if (!repeatable || attempt === ATTEMPTS) {
        throw new ServiceError({
          cause: error,
          message: "O Google Sheets não respondeu.",
        });
      }

      await sleep(RETRY_DELAY_MS * attempt);
      continue;
    }

    const text = await response.text();

    if (
      repeatable &&
      BUSY_STATUSES.has(response.status) &&
      attempt < ATTEMPTS
    ) {
      await sleep(RETRY_DELAY_MS * attempt);
      continue;
    }

    return { status: response.status, text };
  }
}

// "A", "A e B", "A, B e C"
function listNames(names) {
  return names.length === 1
    ? names[0]
    : `${names.slice(0, -1).join(", ")} e ${names.at(-1)}`;
}

function quote(title) {
  return `'${title.replaceAll("'", "''")}'`;
}

// 0 is A, 25 is Z, 26 is AA
function columnName(index) {
  let name = "";

  for (
    let number = index + 1;
    number > 0;
    number = Math.floor((number - 1) / 26)
  ) {
    name = String.fromCharCode(65 + ((number - 1) % 26)) + name;
  }

  return name;
}

function clean(value) {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function isNetworkFailure(error) {
  return (
    (error instanceof TypeError && error.message === "fetch failed") ||
    error?.name === "TimeoutError" ||
    error?.name === "AbortError"
  );
}

const sheets = {
  SCOPE,
  urls,
  settings,
  connect,
};

export default sheets;
