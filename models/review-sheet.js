import database from "#infra/database.js";
import {
  InternalServerError,
  NotFoundError,
  ServiceError,
  SheetError,
  ValidationError,
} from "#infra/errors.js";
import queue from "#infra/queue.js";
import sheets from "#infra/sheets.js";
import contractStatus from "#models/contract-status.js";

// The review spreadsheet (planilha da 2ª conferência) has one row per contract of the launch that passed
// the first review. A sync compares it with the latest reading: a simulation only reports what it found,
// and a write also appends the missing rows to the end of the table and rewrites the divergences tab.
// Rows that are already in the table are never changed: the reviewers own them.

const MODES = ["simulation", "write"];
// The contracts that go into the spreadsheet
const ELIGIBLE_STATUSES = new Set([
  "approved",
  "approved_with_pending",
  "pending",
]);
// The table's first columns, the only ones the Terene writes
const COLUMNS = ["Empreendimento", "Vendedor", "Identificador", "Cliente"];
const DIVERGENCES_TAB = "Divergências";
// The source lists the contracts sent in the last 12 months. One that leaves the list that way is not a
// divergence: its row simply stays in the spreadsheet.
const LIST_WINDOW_MS = 365 * 24 * 60 * 60 * 1000;
const DISPLAY_TIME_ZONE = "America/Sao_Paulo";
const RECENT_LIMIT = 20;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PUBLIC_COLUMNS = `
  id, mode, status, simulation_id, reading_id, reading_finished_at, sheet_row_count, eligible_count,
  new_rows, skipped, divergences, blank_rows, written_count, verification, error, created_at,
  started_at, finished_at
`;
// Postgres code of a unique index refusing a row
const UNIQUE_VIOLATION = "23505";

// Case and accents do not count, as in the spreadsheet's own order: "celeste" comes before "Cicero"
const collator = new Intl.Collator("pt-BR", {
  sensitivity: "base",
  numeric: true,
});
const momentFormat = new Intl.DateTimeFormat("pt-BR", {
  timeZone: DISPLAY_TIME_ZONE,
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

// The development's contracts as the latest finished reading left them, read in one statement so a
// reading that finishes meanwhile cannot mix two lists
const LATEST_CONTRACTS = `
  WITH latest AS (
    SELECT id, finished_at FROM readings WHERE status = 'done' ORDER BY finished_at DESC LIMIT 1
  )
  SELECT
    latest.id AS reading_id,
    latest.finished_at AS reading_finished_at,
    contracts.source_code,
    contracts.identifier,
    contracts.client_name,
    contracts.broker,
    contracts.status,
    contracts.sent_at,
    contracts.last_seen_at,
    contracts.last_reading_id = latest.id AS in_latest
  FROM latest
  LEFT JOIN contracts ON contracts.development = $1
  ORDER BY contracts.source_code;
`;

// Creates a sync and hands it to the worker. A write names the simulation whose rows it appends.
async function request({ mode, simulationId } = {}) {
  if (!MODES.includes(mode)) {
    throw new ValidationError({
      message: 'Informe "mode" com "simulation" ou "write".',
      action:
        'Envie {"mode": "simulation"} para simular ou {"mode": "write", "simulation_id": "<id>"} para gravar.',
    });
  }

  const readings = await database.query(
    "SELECT 1 FROM readings WHERE status = 'done' LIMIT 1;",
  );

  if (readings.rowCount === 0) {
    throw noReading();
  }

  if (mode === "write") {
    await checkSimulation(simulationId);
  }

  const result = await database.query({
    text: `INSERT INTO sheet_syncs (mode, simulation_id) VALUES ($1, $2) RETURNING ${PUBLIC_COLUMNS};`,
    values: [mode, mode === "write" ? simulationId : null],
  });
  const [sync] = result.rows;

  try {
    await queue.send(queue.names.sheetSyncs, { syncId: sync.id });
  } catch (error) {
    await recordFailure(sync.id, error);
    throw error;
  }

  return serialize(sync);
}

async function checkSimulation(simulationId) {
  const invalid = new ValidationError({
    message: 'Para gravar, informe em "simulation_id" uma simulação concluída.',
    action:
      "Simule, confira as linhas e grave a partir do resultado da simulação.",
  });

  if (!UUID.test(String(simulationId))) {
    throw invalid;
  }

  const result = await database.query({
    text: "SELECT 1 FROM sheet_syncs WHERE id = $1 AND mode = 'simulation' AND status = 'done';",
    values: [simulationId],
  });

  if (result.rowCount === 0) {
    throw invalid;
  }
}

async function findRecent() {
  const result = await database.query(
    `SELECT ${PUBLIC_COLUMNS} FROM sheet_syncs ORDER BY created_at DESC LIMIT ${RECENT_LIMIT};`,
  );

  return result.rows.map(serialize);
}

async function findById(id) {
  const notFound = new NotFoundError({
    message: "Comparação com a planilha não encontrada.",
    action: "Verifique se o id está certo.",
  });

  if (!UUID.test(String(id))) {
    throw notFound;
  }

  const result = await database.query({
    text: `SELECT ${PUBLIC_COLUMNS} FROM sheet_syncs WHERE id = $1;`,
    values: [id],
  });

  if (result.rowCount === 0) {
    throw notFound;
  }

  return serialize(result.rows[0]);
}

// What the spreadsheet page shows: the configuration, the latest sync whatever its status, the latest
// one that finished and the latest finished reading
async function getOverview() {
  const [latestSync, latestResult, latestReading] = await Promise.all([
    database.query(
      `SELECT ${PUBLIC_COLUMNS} FROM sheet_syncs ORDER BY created_at DESC LIMIT 1;`,
    ),
    database.query(
      `SELECT ${PUBLIC_COLUMNS} FROM sheet_syncs WHERE status = 'done' ORDER BY finished_at DESC LIMIT 1;`,
    ),
    database.query(
      "SELECT id, finished_at FROM readings WHERE status = 'done' ORDER BY finished_at DESC LIMIT 1;",
    ),
  ]);
  const { configured, missing, tab, development } = sheets.settings();
  const first = (result) => (result.rows[0] ? serialize(result.rows[0]) : null);

  return {
    settings: { configured, missing, tab, development },
    latestSync: first(latestSync),
    latestResult: first(latestResult),
    latestReading: first(latestReading),
  };
}

// Run by the worker for each sync in the queue
async function run(syncId) {
  let started;

  try {
    started = await database.query({
      text: `
        UPDATE sheet_syncs SET status = 'running', started_at = now()
        WHERE id = $1 AND status = 'queued'
        RETURNING mode, (SELECT new_rows FROM sheet_syncs AS simulation WHERE simulation.id = sheet_syncs.simulation_id) AS simulated_rows;
      `,
      values: [syncId],
    });
  } catch (error) {
    if (error.code !== UNIQUE_VIOLATION) {
      throw error;
    }

    await recordFailure(
      syncId,
      new SheetError({
        message: "Outra gravação na planilha estava em andamento.",
        action: "Espere ela terminar, simule de novo e grave.",
      }),
    );
    return;
  }

  if (started.rowCount === 0) {
    return;
  }

  const [{ mode, simulated_rows: simulatedRows }] = started.rows;

  try {
    if (mode === "write" && !simulatedRows) {
      throw new SheetError({
        message: "A simulação desta gravação não existe mais.",
        action: "Simule de novo e grave a partir da nova simulação.",
      });
    }

    const connection = await sheets.connect();
    const latest = await loadLatestContracts(connection.development);
    const table = await connection.readTable();
    checkHeader(table.header);

    const plan = compare({
      table,
      contracts: latest.contracts,
      readingFinishedAt: latest.readingFinishedAt,
      development: connection.development,
    });

    await database.query({
      text: `
        UPDATE sheet_syncs
        SET reading_id = $2, reading_finished_at = $3, sheet_row_count = $4, eligible_count = $5,
          new_rows = $6, skipped = $7, divergences = $8, blank_rows = $9
        WHERE id = $1;
      `,
      values: [
        syncId,
        latest.readingId,
        latest.readingFinishedAt,
        plan.sheetRowCount,
        plan.eligibleCount,
        JSON.stringify(plan.newRows),
        JSON.stringify(plan.skipped),
        JSON.stringify(plan.divergences),
        JSON.stringify(plan.blankRows),
      ],
    });

    console.log(
      `[worker] sheet sync ${syncId} (${mode}): ${plan.sheetRowCount} rows in the sheet, ${plan.eligibleCount} eligible, ${plan.newRows.length} new, ${plan.skipped.length} skipped, ${plan.divergences.length} divergences, ${plan.blankRows.length} blank rows`,
    );

    if (mode === "simulation") {
      await finish(syncId, {});
      return;
    }

    if (plan.blankRows.length > 0) {
      throw new SheetError({
        message: `A tabela tem linha em branco no meio (${describeRows(plan.blankRows)}). O Terene só grava depois da última linha preenchida.`,
        action:
          "Apague ou preencha essas linhas na planilha, simule de novo e grave.",
      });
    }

    if (!sameRows(simulatedRows, plan.newRows)) {
      throw new SheetError({
        message:
          "A planilha ou a leitura mudou desde a simulação: as linhas novas não são mais as mesmas.",
        action:
          "Simule de novo, confira as linhas e grave a partir da nova simulação.",
      });
    }

    await connection.writeTab(
      DIVERGENCES_TAB,
      divergencesTab(plan, latest.readingFinishedAt),
    );
    await connection.appendRows(table, plan.newRows.map(rowValues));

    const verification =
      plan.newRows.length > 0
        ? verify(table, await connection.readTable(), plan.newRows)
        : { ok: true, message: "Nenhuma linha nova para gravar." };

    console.log(
      `[worker] sheet sync ${syncId}: appended ${plan.newRows.length} rows, verification ${verification.ok ? "ok" : "failed"}`,
    );

    await finish(syncId, {
      writtenCount: plan.newRows.length,
      verification,
    });
  } catch (error) {
    await recordFailure(syncId, error);
  }
}

async function loadLatestContracts(development) {
  const result = await database.query({
    text: LATEST_CONTRACTS,
    values: [development],
  });

  if (result.rowCount === 0) {
    throw noReading();
  }

  const [first] = result.rows;

  return {
    readingId: first.reading_id,
    readingFinishedAt: first.reading_finished_at.toISOString(),
    contracts: result.rows
      .filter((row) => row.source_code !== null)
      .map((row) => ({
        code: Number(row.source_code),
        identifier: row.identifier,
        clientName: row.client_name,
        broker: row.broker,
        status: row.status,
        sentAt: row.sent_at.toISOString(),
        lastSeenAt: row.last_seen_at.toISOString(),
        inLatest: row.in_latest,
      })),
  };
}

function checkHeader(header) {
  const matches = COLUMNS.every(
    (name, index) => nameKey(header[index]) === nameKey(name),
  );

  if (!matches) {
    throw new SheetError({
      message:
        "A tabela da planilha não começa pelas colunas Empreendimento, Vendedor, Identificador e Cliente.",
      action:
        "Confira se REVIEW_SHEET_TAB aponta para a aba da 2ª conferência.",
    });
  }
}

// Compares the table with the reading: which contracts are missing from it, which of its rows no longer
// match, and where it has blank rows in the middle
function compare({ table, contracts, readingFinishedAt, development }) {
  const filled = table.rows.filter((row) => !isBlank(row));
  const lastFilled = filled.at(-1)?.row ?? 1;
  const blankRows = table.rows
    .filter((row) => row.row < lastFilled && isBlank(row))
    .map((row) => row.row);

  const contractsByKey = groupBy(contracts, (contract) =>
    identifierKey(
      toSheetIdentifier(contract.identifier) ?? contract.identifier,
    ),
  );
  const rowsByKey = groupBy(
    filled.filter((row) => row.cells[2] !== ""),
    (row) => identifierKey(row.cells[2]),
  );

  const divergences = [];

  for (const row of filled) {
    const [rowDevelopment, seller, identifier, client] = row.cells;
    const at = { row: row.row, identifier };

    if (identifier === "") {
      divergences.push(
        divergence(at, "no_identifier", "Linha sem identificador", "", ""),
      );
      continue;
    }

    const key = identifierKey(identifier);
    const [firstRow] = rowsByKey.get(key);

    if (firstRow.row !== row.row) {
      divergences.push(
        divergence(
          at,
          "repeated",
          `Identificador repetido na planilha (primeiro na linha ${firstRow.row})`,
          identifier,
          "",
        ),
      );
      continue;
    }

    if (
      rowDevelopment !== "" &&
      nameKey(rowDevelopment) !== nameKey(development)
    ) {
      divergences.push(
        divergence(
          at,
          "development",
          "Empreendimento diferente do lançamento",
          rowDevelopment,
          development,
        ),
      );
      continue;
    }

    const candidates = contractsByKey.get(key) ?? [];
    const contract = pickContract(candidates);
    const eligibleCandidates = candidates.filter(
      (candidate) =>
        candidate.inLatest && ELIGIBLE_STATUSES.has(candidate.status),
    );

    if (eligibleCandidates.length > 1) {
      divergences.push(
        divergence(
          at,
          "duplicate",
          "Mais de um contrato do sistema com esse identificador",
          identifier,
          eligibleCandidates.map((candidate) => candidate.code).join(", "),
        ),
      );
      continue;
    }

    if (!contract) {
      divergences.push(
        divergence(
          at,
          "missing",
          "Não está na lista do sistema",
          identifier,
          "",
        ),
      );
      continue;
    }

    if (!contract.inLatest) {
      if (!leftTheList(contract, readingFinishedAt)) {
        divergences.push(
          divergence(
            at,
            "gone",
            `Saiu da lista do sistema (visto pela última vez em ${formatMoment(contract.lastSeenAt)})`,
            identifier,
            "",
          ),
        );
      }
      continue;
    }

    if (!ELIGIBLE_STATUSES.has(contract.status)) {
      divergences.push(
        divergence(
          at,
          "status",
          "Status fora da planilha",
          "",
          contractStatus.find(contract.status).label,
        ),
      );
      continue;
    }

    if (nameKey(seller) !== nameKey(contract.broker)) {
      divergences.push(
        divergence(
          at,
          "seller",
          "Vendedor diferente",
          seller,
          contract.broker ?? "",
        ),
      );
    }

    if (nameKey(client) !== nameKey(contract.clientName)) {
      divergences.push(
        divergence(
          at,
          "client",
          "Cliente diferente",
          client,
          contract.clientName,
        ),
      );
    }
  }

  const newRows = [];
  const skipped = [];
  let eligibleCount = 0;

  for (const [key, candidates] of contractsByKey) {
    const eligible = candidates.filter(
      (contract) => contract.inLatest && ELIGIBLE_STATUSES.has(contract.status),
    );
    eligibleCount += eligible.length;

    if (eligible.length === 0 || rowsByKey.has(key)) {
      continue;
    }

    if (eligible.length > 1) {
      skipped.push(
        ...eligible.map((contract) =>
          skip(
            contract,
            "Mais de um contrato do sistema com esse identificador",
          ),
        ),
      );
      continue;
    }

    const [contract] = eligible;
    const identifier = toSheetIdentifier(contract.identifier);

    if (!identifier) {
      skipped.push(skip(contract, "Identificador fora do padrão QD … LT …"));
      continue;
    }

    if (!contract.broker) {
      skipped.push(skip(contract, "Contrato sem corretor no sistema"));
      continue;
    }

    newRows.push({
      code: contract.code,
      development,
      seller: contract.broker,
      identifier,
      client: contract.clientName,
      status: contract.status,
    });
  }

  newRows.sort(
    (first, second) =>
      collator.compare(first.seller, second.seller) ||
      collator.compare(first.client, second.client) ||
      collator.compare(first.identifier, second.identifier),
  );
  skipped.sort((first, second) => first.code - second.code);

  return {
    sheetRowCount: filled.length,
    eligibleCount,
    newRows,
    skipped,
    divergences,
    blankRows,
  };
}

// "QD 141A LT 014" in the source is "QUADRA 141A LOTE 014" in the spreadsheet
function toSheetIdentifier(identifier) {
  const match = /^QD\s*(\d+[A-Z]*)\s+LT\s*(\d+[A-Z]*)$/i.exec(
    String(identifier ?? "").trim(),
  );

  return match
    ? `QUADRA ${match[1].toUpperCase()} LOTE ${match[2].toUpperCase()}`
    : null;
}

// The key that finds a contract's row, with or without zeros on the left: someone may type "QUADRA 9A"
function identifierKey(identifier) {
  const text = nameKey(identifier);
  const match =
    /^(?:QUADRA|QD)\s*0*(\d+[A-Z]*)\s*(?:LOTE|LT)\s*0*(\d+[A-Z]*)$/.exec(text);

  return match ? `${match[1]}-${match[2]}` : text;
}

function nameKey(text) {
  return String(text ?? "")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase();
}

// Two contracts can share a lot, as a cancelled sale and the new one: the one in the latest reading wins,
// then the one that goes into the spreadsheet, then the one sent last
function pickContract(candidates) {
  const rank = (contract) =>
    (contract.inLatest ? 2 : 0) +
    (ELIGIBLE_STATUSES.has(contract.status) ? 1 : 0);

  return (
    [...candidates].sort(
      (first, second) =>
        rank(second) - rank(first) ||
        Date.parse(second.sentAt) - Date.parse(first.sentAt),
    )[0] ?? null
  );
}

function leftTheList(contract, readingFinishedAt) {
  return (
    Date.parse(contract.sentAt) < Date.parse(readingFinishedAt) - LIST_WINDOW_MS
  );
}

function isBlank(row) {
  return row.cells.every((cell) => cell === "");
}

function groupBy(items, keyOf) {
  const groups = new Map();

  for (const item of items) {
    const key = keyOf(item);
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }

  return groups;
}

function divergence({ row, identifier }, kind, description, sheet, source) {
  return { row, identifier, kind, description, sheet, source };
}

function skip(contract, reason) {
  return { code: contract.code, identifier: contract.identifier, reason };
}

function rowValues(row) {
  return [row.development, row.seller, row.identifier, row.client];
}

// The rows a write appends are the ones its simulation showed, value by value and in the same order
function sameRows(simulated, planned) {
  const keyOf = (row) => JSON.stringify([row.code, ...rowValues(row)]);

  return (
    simulated.length === planned.length &&
    simulated.every((row, index) => keyOf(row) === keyOf(planned[index]))
  );
}

// The divergences tab is rewritten on every write; it is the Terene's, never the reviewers'
function divergencesTab(plan, readingFinishedAt) {
  const reading = formatMoment(readingFinishedAt);
  const rows = [
    ...plan.divergences.map((item) => [
      item.row,
      item.identifier,
      item.description,
      item.sheet,
      item.source,
      reading,
    ]),
    ...plan.skipped.map((item) => [
      "",
      toSheetIdentifier(item.identifier) ?? item.identifier,
      `Não entrou na planilha: ${item.reason}`,
      "",
      item.identifier,
      reading,
    ]),
  ];

  return [
    [
      "Linha",
      "Identificador",
      "Divergência",
      "Na planilha",
      "No sistema",
      "Leitura",
    ],
    ...(rows.length > 0
      ? rows
      : [["", "", "Nenhuma divergência", "", "", reading]]),
  ];
}

// After a write the table is read again: the rows that were there keep their first columns, and the new
// ones come after them, together and in the order they were sent
function verify(before, after, appended) {
  const keyOf = (cells) =>
    cells
      .slice(0, COLUMNS.length)
      .map((cell) => cell.replace(/\s+/g, " ").trim())
      .join("\u0000");
  const beforeRows = before.rows.filter((row) => !isBlank(row));
  const afterRows = after.rows.filter((row) => !isBlank(row));
  const kept = beforeRows.every(
    (row, index) =>
      afterRows[index] && keyOf(afterRows[index].cells) === keyOf(row.cells),
  );

  if (!kept) {
    return {
      ok: false,
      message:
        "Linhas que já estavam na tabela mudaram durante a gravação. Confira a planilha.",
    };
  }

  const expected = appended.map((row) => keyOf(rowValues(row)));
  const start = afterRows.findIndex(
    (row, index) =>
      index >= beforeRows.length && keyOf(row.cells) === expected[0],
  );
  const landed =
    start >= 0 &&
    expected.every(
      (key, offset) =>
        afterRows[start + offset] &&
        keyOf(afterRows[start + offset].cells) === key,
    );

  if (!landed) {
    return {
      ok: false,
      message:
        "As linhas novas não apareceram juntas no fim da tabela. Confira a planilha.",
    };
  }

  const firstRow = afterRows[start].row;
  const lastRow = afterRows[start + expected.length - 1].row;

  return {
    ok: true,
    first_row: firstRow,
    last_row: lastRow,
    message:
      firstRow === lastRow
        ? `Linha ${firstRow} conferida no fim da tabela.`
        : `Linhas ${firstRow} a ${lastRow} conferidas no fim da tabela.`,
  };
}

async function finish(syncId, { writtenCount = null, verification = null }) {
  await database.query({
    text: "UPDATE sheet_syncs SET status = 'done', written_count = $2, verification = $3, finished_at = now() WHERE id = $1;",
    values: [
      syncId,
      writtenCount,
      verification && JSON.stringify(verification),
    ],
  });
}

async function recordFailure(syncId, error) {
  const publicError =
    error instanceof SheetError ||
    error instanceof ServiceError ||
    error instanceof ValidationError
      ? error
      : new InternalServerError({ cause: error });

  console.error(
    `[worker] sheet sync ${syncId} failed: ${publicError.message}`,
    publicError instanceof InternalServerError ? error : "",
  );

  const { name, message, action } = publicError.toJSON();
  await database.query({
    text: "UPDATE sheet_syncs SET status = 'failed', error = $2, finished_at = now() WHERE id = $1;",
    values: [syncId, JSON.stringify({ name, message, action })],
  });
}

// A sync the worker was running when it stopped would stay "running" forever
async function failInterrupted() {
  const error = {
    name: "InterruptedError",
    message:
      "A comparação com a planilha parou no meio porque o worker foi desligado.",
    action:
      "Simule de novo. Se era uma gravação, confira o fim da tabela: ao gravar de novo, o Terene só acrescenta o que ainda faltar.",
  };

  await database.query({
    text: "UPDATE sheet_syncs SET status = 'failed', error = $1, finished_at = now() WHERE status = 'running';",
    values: [JSON.stringify(error)],
  });
}

function noReading() {
  return new ValidationError({
    message: "Ainda não há leitura concluída para comparar com a planilha.",
    action: "Clique em Ler agora na conferência de contratos e simule de novo.",
  });
}

function describeRows(rows) {
  return rows.length === 1
    ? `linha ${rows[0]}`
    : `linhas ${rows.slice(0, -1).join(", ")} e ${rows.at(-1)}`;
}

// "05/12/2026 16:00", in Brasília
function formatMoment(iso) {
  const parts = Object.fromEntries(
    momentFormat
      .formatToParts(new Date(iso))
      .map(({ type, value }) => [type, value]),
  );

  return `${parts.day}/${parts.month}/${parts.year} ${parts.hour}:${parts.minute}`;
}

function serialize(sync) {
  return Object.fromEntries(
    Object.entries(sync).map(([key, value]) => [
      key,
      value instanceof Date ? value.toISOString() : value,
    ]),
  );
}

const reviewSheet = {
  request,
  findRecent,
  findById,
  getOverview,
  run,
  failInterrupted,
};

export default reviewSheet;
