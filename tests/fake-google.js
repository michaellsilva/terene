import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";

// Plays Google in the tests: the OAuth endpoints and the part of the Sheets API the Terene uses, with a
// spreadsheet kept in memory. Like fake-source.js, it runs inside the Jest process, so a test sets the
// table and reads what the worker wrote directly.
const HOST = "127.0.0.1";
const PORT = 4020;
const SCOPE = "https://www.googleapis.com/auth/spreadsheets";

// The table's header in the real spreadsheet. The Terene writes only the first four columns.
const HEADER = [
  "Empreendimento",
  "Vendedor",
  "Identificador",
  "Cliente",
  "RESPONSAVEL",
  "STATUS",
  "CONTRATO REENVIADO PARA ASSINATURA?",
  "OBSERVAÇÃO",
];

async function start() {
  const state = {};
  reset();

  function reset() {
    Object.assign(state, {
      spreadsheetId: process.env.REVIEW_SHEET_ID,
      title: "Planilha de testes",
      sheets: [],
      nextSheetId: 100,
      authorizationCodes: new Map(),
      denyAuthorization: false,
      refreshTokens: new Set([process.env.GOOGLE_SHEETS_REFRESH_TOKEN]),
      accessTokens: new Set(),
      expiresIn: 3599,
      forbidden: false,
      apiDisabled: false,
      // Statuses to answer the next API calls with, before doing anything
      failures: [],
      // Appends to apply and then drop at the socket, as an answer lost on the way back
      appendsToDrop: 0,
      // API calls to refuse as if the access token had expired early
      callsToRefuse: 0,
      tokenRequests: [],
      requests: [],
      batchRequests: [],
    });
    setTable({ rows: [] });
  }

  // The review tab with its table: header, data rows, then free rows still inside the table
  function setTable({
    tab = process.env.REVIEW_SHEET_TAB,
    header = HEADER,
    rows,
    freeRows = 0,
    gridRows,
  }) {
    const cells = [
      [...header],
      ...rows.map((row) => [...row]),
      ...Array.from({ length: freeRows }, () => []),
    ];
    state.sheets = [
      {
        properties: {
          sheetId: 0,
          title: tab,
          gridProperties: {
            rowCount: gridRows ?? cells.length + 5,
            columnCount: header.length + 5,
            frozenRowCount: 1,
          },
        },
        tables: [
          {
            tableId: "1530691635",
            name: "Tabela_1",
            range: {
              sheetId: 0,
              startRowIndex: 0,
              endRowIndex: cells.length,
              startColumnIndex: 0,
              endColumnIndex: header.length,
            },
          },
        ],
        cells,
      },
    ];
  }

  // A tab as the tests read it: the table's data rows, or every row of a tab without a table
  function tab(title) {
    const sheet = state.sheets.find(
      (candidate) => candidate.properties.title === title,
    );

    if (!sheet) {
      return null;
    }

    const [table] = sheet.tables;
    const rows = table
      ? sheet.cells.slice(1, table.range.endRowIndex)
      : sheet.cells;

    return {
      rowCount: sheet.properties.gridProperties.rowCount,
      tableRange: table ? { ...table.range } : null,
      rows: trimRows(rows.map((row) => [...row])),
    };
  }

  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) {
      body += chunk;
    }

    const url = new URL(request.url, `http://${HOST}:${PORT}`);
    state.requests.push(`${request.method} ${url.pathname}`);

    try {
      if (request.method === "GET" && url.pathname === "/o/oauth2/v2/auth") {
        return authorize(url, response);
      }

      if (request.method === "POST" && url.pathname === "/token") {
        return token(body, response);
      }

      if (url.pathname.startsWith("/v4/spreadsheets/")) {
        return api(request, url, body, response);
      }

      return send(response, 404, { error: "not_found" });
    } catch (error) {
      return send(response, 500, {
        error: { code: 500, message: error.message, status: "INTERNAL" },
      });
    }
  });

  function authorize(url, response) {
    const params = url.searchParams;
    const redirectUri = params.get("redirect_uri") ?? "";
    const problems = [
      params.get("client_id") !== process.env.GOOGLE_SHEETS_CLIENT_ID &&
        "client_id",
      !/^http:\/\/127\.0\.0\.1:\d+$/.test(redirectUri) && "redirect_uri",
      params.get("response_type") !== "code" && "response_type",
      !params.get("scope")?.split(" ").includes(SCOPE) && "scope",
      params.get("code_challenge_method") !== "S256" && "code_challenge_method",
      !/^[\w-]{43}$/.test(params.get("code_challenge") ?? "") &&
        "code_challenge",
      params.get("access_type") !== "offline" && "access_type",
      params.get("prompt") !== "consent" && "prompt",
      !params.get("state") && "state",
    ].filter(Boolean);

    if (problems.length > 0) {
      response.writeHead(400, { "content-type": "text/plain" });
      return response.end(`invalid_request: ${problems.join(", ")}`);
    }

    const target = new URL(redirectUri);
    target.searchParams.set("state", params.get("state"));

    if (state.denyAuthorization) {
      target.searchParams.set("error", "access_denied");
    } else {
      const code = `4/test-${randomUUID()}`;
      state.authorizationCodes.set(code, {
        challenge: params.get("code_challenge"),
        redirectUri,
      });
      target.searchParams.set("code", code);
      target.searchParams.set("scope", SCOPE);
    }

    response.writeHead(302, { location: target.href });
    return response.end();
  }

  function token(body, response) {
    const form = new URLSearchParams(body);
    const grantType = form.get("grant_type");
    state.tokenRequests.push(grantType);

    if (
      form.get("client_id") !== process.env.GOOGLE_SHEETS_CLIENT_ID ||
      form.get("client_secret") !== process.env.GOOGLE_SHEETS_CLIENT_SECRET
    ) {
      return send(response, 401, {
        error: "invalid_client",
        error_description: "The OAuth client was not found.",
      });
    }

    const invalidGrant = () =>
      send(response, 400, {
        error: "invalid_grant",
        error_description: "Token has been expired or revoked.",
      });

    if (grantType === "refresh_token") {
      if (!state.refreshTokens.has(form.get("refresh_token"))) {
        return invalidGrant();
      }

      return send(response, 200, issueAccessToken());
    }

    if (grantType === "authorization_code") {
      const code = state.authorizationCodes.get(form.get("code"));
      state.authorizationCodes.delete(form.get("code"));
      const digest = createHash("sha256")
        .update(form.get("code_verifier") ?? "")
        .digest("base64url");

      if (
        !code ||
        code.challenge !== digest ||
        code.redirectUri !== form.get("redirect_uri")
      ) {
        return invalidGrant();
      }

      const refreshToken = `1//test-${randomUUID()}`;
      state.refreshTokens.add(refreshToken);

      return send(response, 200, {
        ...issueAccessToken(),
        refresh_token: refreshToken,
      });
    }

    return send(response, 400, { error: "unsupported_grant_type" });
  }

  function issueAccessToken() {
    const accessToken = `ya29.test-${randomUUID()}`;
    state.accessTokens.add(accessToken);

    return {
      access_token: accessToken,
      expires_in: state.expiresIn,
      scope: SCOPE,
      token_type: "Bearer",
    };
  }

  function api(request, url, body, response) {
    const accessToken = /^Bearer (.+)$/.exec(
      request.headers.authorization ?? "",
    )?.[1];

    if (state.callsToRefuse > 0 || !state.accessTokens.has(accessToken)) {
      state.callsToRefuse = Math.max(0, state.callsToRefuse - 1);
      return apiError(
        response,
        401,
        "UNAUTHENTICATED",
        "Request had invalid authentication credentials.",
      );
    }

    if (state.failures.length > 0) {
      return apiError(response, state.failures.shift(), "UNAVAILABLE", "Busy");
    }

    if (state.apiDisabled) {
      return apiError(
        response,
        403,
        "PERMISSION_DENIED",
        "Google Sheets API has not been used in project 0 before or it is disabled.",
        [
          {
            "@type": "type.googleapis.com/google.rpc.ErrorInfo",
            reason: "SERVICE_DISABLED",
          },
        ],
      );
    }

    if (state.forbidden) {
      return apiError(
        response,
        403,
        "PERMISSION_DENIED",
        "The caller does not have permission",
      );
    }

    const match = /^\/v4\/spreadsheets\/([^/:]+)(.*)$/.exec(url.pathname);
    const [, id, rest] = match;

    if (decodeURIComponent(id) !== state.spreadsheetId) {
      return apiError(
        response,
        404,
        "NOT_FOUND",
        "Requested entity was not found.",
      );
    }

    if (request.method === "GET" && rest === "") {
      // Like Google's JSON, without the fields that are zero, as the first tab's sheetId
      return send(
        response,
        200,
        omitZeros({
          spreadsheetId: state.spreadsheetId,
          properties: { title: state.title },
          sheets: state.sheets.map((sheet) => ({
            properties: sheet.properties,
            ...(sheet.tables.length > 0 ? { tables: sheet.tables } : {}),
          })),
        }),
      );
    }

    if (request.method === "POST" && rest === ":batchUpdate") {
      return batchUpdate(request, JSON.parse(body), response);
    }

    const values = /^\/values\/([^/]+?)(:clear)?$/.exec(rest);

    if (values) {
      const range = parseRange(decodeURIComponent(values[1]));

      if (!range) {
        return apiError(
          response,
          400,
          "INVALID_ARGUMENT",
          "Unable to parse range",
        );
      }

      if (request.method === "GET" && !values[2]) {
        return readValues(range, response);
      }

      if (request.method === "POST" && values[2]) {
        range.sheet.cells = range.sheet.cells.map(() => []);
        return send(response, 200, { spreadsheetId: state.spreadsheetId });
      }

      if (
        request.method === "PUT" &&
        !values[2] &&
        url.searchParams.get("valueInputOption") === "RAW"
      ) {
        return writeValues(range, JSON.parse(body), response);
      }
    }

    return apiError(response, 400, "INVALID_ARGUMENT", "Unsupported call");
  }

  // 'Title'!A1:H10, or 'Title' for the whole tab
  function parseRange(text) {
    const match = /^'((?:[^']|'')+)'(?:!([A-Z]+)(\d+):([A-Z]+)(\d+))?$/.exec(
      text,
    );

    if (!match) {
      return null;
    }

    const title = match[1].replaceAll("''", "'");
    const sheet = state.sheets.find(
      (candidate) => candidate.properties.title === title,
    );

    if (!sheet) {
      return null;
    }

    const grid = sheet.properties.gridProperties;

    return match[2]
      ? {
          sheet,
          text,
          firstRow: Number(match[3]) - 1,
          lastRow: Number(match[5]) - 1,
          firstColumn: columnIndex(match[2]),
          lastColumn: columnIndex(match[4]),
        }
      : {
          sheet,
          text,
          firstRow: 0,
          lastRow: grid.rowCount - 1,
          firstColumn: 0,
          lastColumn: grid.columnCount - 1,
        };
  }

  // Like Google, leaves out empty cells at the end of each row and empty rows at the end
  function readValues(range, response) {
    const rows = [];

    for (let row = range.firstRow; row <= range.lastRow; row++) {
      const cells = [];

      for (
        let column = range.firstColumn;
        column <= range.lastColumn;
        column++
      ) {
        cells.push(range.sheet.cells[row]?.[column] ?? "");
      }

      rows.push(cells);
    }

    const values = trimRows(rows);

    return send(response, 200, {
      range: range.text,
      majorDimension: "ROWS",
      ...(values.length > 0 ? { values } : {}),
    });
  }

  function writeValues(range, body, response) {
    const grid = range.sheet.properties.gridProperties;
    const values = body.values ?? [];

    if (range.firstRow + values.length > grid.rowCount) {
      return apiError(
        response,
        400,
        "INVALID_ARGUMENT",
        `Range (${range.text}) exceeds grid limits. Max rows: ${grid.rowCount}`,
      );
    }

    values.forEach((row, rowOffset) => {
      const target = (range.sheet.cells[range.firstRow + rowOffset] ??= []);
      row.forEach((value, columnOffset) => {
        target[range.firstColumn + columnOffset] = String(value);
      });
    });

    return send(response, 200, {
      spreadsheetId: state.spreadsheetId,
      updatedRange: range.text,
      updatedRows: values.length,
    });
  }

  function batchUpdate(request, body, response) {
    state.batchRequests.push(body.requests);
    const replies = [];

    for (const item of body.requests ?? []) {
      const [kind] = Object.keys(item);
      const result = applyRequest(kind, item[kind]);

      if (result.error) {
        return apiError(response, 400, "INVALID_ARGUMENT", result.error);
      }

      replies.push(result.reply);
    }

    if (
      state.appendsToDrop > 0 &&
      body.requests.some((item) => item.appendCells)
    ) {
      state.appendsToDrop--;
      request.socket.destroy();
      return undefined;
    }

    return send(response, 200, { spreadsheetId: state.spreadsheetId, replies });
  }

  function applyRequest(kind, request) {
    if (kind === "appendCells") {
      return appendCells(request);
    }

    if (kind === "addSheet") {
      const title = request.properties?.title;

      if (state.sheets.some((sheet) => sheet.properties.title === title)) {
        return { error: `A sheet with the name "${title}" already exists.` };
      }

      const properties = {
        sheetId: state.nextSheetId++,
        title,
        gridProperties: {
          rowCount: 1000,
          columnCount: 26,
          frozenRowCount: 0,
          ...request.properties.gridProperties,
        },
      };
      state.sheets.push({ properties, tables: [], cells: [] });
      return {
        reply: { addSheet: { properties: structuredClone(properties) } },
      };
    }

    if (kind === "appendDimension") {
      const sheet = state.sheets.find(
        (candidate) => candidate.properties.sheetId === request.sheetId,
      );

      if (!sheet || request.dimension !== "ROWS" || !(request.length > 0)) {
        return { error: "Invalid appendDimension request" };
      }

      sheet.properties.gridProperties.rowCount += request.length;
      return { reply: {} };
    }

    return { error: `Unsupported request ${kind}` };
  }

  // Fills the table's free rows at its end first, then grows the table and the grid, as Google does
  function appendCells({ sheetId, tableId, rows, fields }) {
    const sheet = state.sheets.find(
      (candidate) => candidate.properties.sheetId === sheetId,
    );
    const table = sheet?.tables.find(
      (candidate) => candidate.tableId === tableId,
    );

    if (!table || fields !== "userEnteredValue" || !Array.isArray(rows)) {
      return { error: "Invalid appendCells request" };
    }

    let lastFilled = table.range.startRowIndex;

    for (
      let row = table.range.startRowIndex;
      row < table.range.endRowIndex;
      row++
    ) {
      if ((sheet.cells[row] ?? []).some((cell) => cell !== "")) {
        lastFilled = row;
      }
    }

    let next = lastFilled + 1;

    for (const row of rows) {
      const values = row.values.map((cell) => {
        const value = cell.userEnteredValue;

        if (
          !value ||
          Object.keys(value).length !== 1 ||
          typeof value.stringValue !== "string"
        ) {
          throw new Error("Only stringValue cells are expected");
        }

        return value.stringValue;
      });

      if (next >= table.range.endRowIndex) {
        sheet.cells.splice(table.range.endRowIndex, 0, []);
        table.range.endRowIndex++;
        sheet.properties.gridProperties.rowCount++;
      }

      const target = (sheet.cells[next] ??= []);
      values.forEach((value, offset) => {
        target[table.range.startColumnIndex + offset] = value;
      });
      next++;
    }

    return { reply: {} };
  }

  function apiError(response, code, status, message, details) {
    return send(response, code, {
      error: { code, message, status, ...(details ? { details } : {}) },
    });
  }

  function send(response, status, body) {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  }

  server.listen(PORT, HOST);
  await once(server, "listening");

  return {
    state,
    reset,
    setTable,
    tab,
    // The table's data rows, as the tests compare them
    rows() {
      return tab(process.env.REVIEW_SHEET_TAB).rows;
    },
    revokeRefreshToken() {
      state.refreshTokens.clear();
    },
    expireAccessTokens() {
      state.accessTokens.clear();
    },
    failNextCalls(...statuses) {
      state.failures.push(...statuses);
    },
    dropNextAppend() {
      state.appendsToDrop = 1;
    },
    refuseNextCall() {
      state.callsToRefuse = 1;
    },
    async close() {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    },
  };
}

function trimRows(rows) {
  const trimmed = rows.map((row) => {
    const cells = row.map((cell) => cell ?? "");

    while (cells.length > 0 && cells.at(-1) === "") {
      cells.pop();
    }

    return cells;
  });

  while (trimmed.length > 0 && trimmed.at(-1).length === 0) {
    trimmed.pop();
  }

  return trimmed;
}

function omitZeros(value) {
  if (Array.isArray(value)) {
    return value.map(omitZeros);
  }

  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, item]) => item !== 0)
        .map(([key, item]) => [key, omitZeros(item)]),
    );
  }

  return value;
}

function columnIndex(name) {
  return (
    [...name].reduce(
      (index, letter) => index * 26 + letter.charCodeAt(0) - 64,
      0,
    ) - 1
  );
}

const fakeGoogle = {
  HEADER,
  start,
};

export default fakeGoogle;
