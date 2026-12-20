import database from "#infra/database.js";
import {
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from "#infra/errors.js";
import attendants from "#models/attendants.js";
import authorization from "#models/authorization.js";
import contractAction from "#models/contract-action.js";
import contract from "#models/contract.js";
import distributionRules from "#models/distribution-rules.js";

// The contracts awaiting review of one city handed out among the people who may receive them, at a
// person's request: who takes part is the person's choice, among who is online, and the split is the
// one of models/distribution-rules.js. Each contract becomes a "Direcionar atendimento" of its own
// (models/contract-action.js), which the worker does one at a time: it reads the contract again, writes
// once and reads it once more. Nothing is written without SOURCE_WRITES=on in the worker.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ACTIVE = "('queued', 'running', 'waiting')";

// The contracts of the latest reading in the cities the user sees, with what the split needs.
// "acting": a contract with an action on its way, which a distribution leaves alone.
const LATEST_CONTRACTS = `
  SELECT contracts.source_code, contracts.city_code, contracts.city_name, contracts.development,
    contracts.identifier, contracts.reviewer, contracts.status, contracts.sent_at,
    EXISTS (
      SELECT 1 FROM contract_actions
      WHERE contract_actions.contract_id = contracts.id AND contract_actions.status IN ${ACTIVE}
    ) AS acting
  FROM contracts
  WHERE contracts.last_reading_id = (
      SELECT id FROM readings WHERE status = 'done' ORDER BY finished_at DESC LIMIT 1
    )
    AND contracts.status <> 'cancelled'
    AND ($1::text[] IS NULL OR contracts.city_code = ANY($1::text[]));
`;

// What the screen needs to propose a split: the contracts awaiting review of the city (and of the
// development, when one is chosen), the oldest first, and who a distribution may give them to, each
// with whether they are online (only who is receives), how many contracts they have in review in the
// cities the user sees, their limit and their teams. "attendants" is null until the worker reads the
// list; "active" is a distribution of the city still on its way.
async function preview(input, user) {
  assertSeesAttendants(user);
  const scope = await scopeOf(input, user);
  const listed = await attendants.ofCity(scope.cityCode, { limits: true });

  return {
    city: scope.city,
    development: scope.development,
    contracts: scope.awaiting.map(
      ({
        source_code: sourceCode,
        development,
        identifier,
        sent_at: sentAt,
      }) => ({
        source_code: Number(sourceCode),
        development,
        identifier,
        ...contract.unitOf(identifier),
        sent_at: sentAt.toISOString(),
      }),
    ),
    attendants: listed && {
      read_at: listed.read_at,
      people: takersOf(listed, scope.loads),
    },
    active: await findActive(scope.cityCode, user),
  };
}

// Hands out the contracts awaiting review of the city among the people chosen ({ city, development,
// people: [codes] }) and gives each one to the worker as an action: the oldest ones, up to the most a
// distribution takes. Returns the distribution as findById does, with "left" (the contracts nobody had
// room for) and "skipped" (the ones that could not enter, with why).
async function request(input, user) {
  assertSeesAttendants(user);
  const chosen = chosenCodes(input?.people);
  const scope = await scopeOf(input, user);

  if (scope.awaiting.length === 0) {
    throw new ValidationError({
      message: "Não há contrato aguardando conferência para distribuir.",
      action: "Recarregue a página para ver os contratos como estão agora.",
    });
  }

  const listed = await attendants.ofCity(scope.cityCode, { limits: true });

  if (!listed) {
    throw new ValidationError({
      message:
        "A lista de quem pode receber os contratos desta cidade ainda não foi lida.",
      action: "Abra o Distribuir de novo para o Terene ler a lista.",
    });
  }

  const people = takersOf(listed, scope.loads).filter(({ code }) =>
    chosen.includes(code),
  );

  if (people.length !== chosen.length) {
    throw new ValidationError({
      message:
        "Alguém entre os escolhidos não está na lista do grupo de conferência da cidade.",
      action: "Abra o Distribuir de novo para ler a lista.",
    });
  }

  if (people.some((person) => !person.online)) {
    throw new ValidationError({
      message:
        "Alguém entre os escolhidos não está online, e a distribuição só manda contrato para quem está online.",
      action: "Abra o Distribuir de novo para ler a lista.",
    });
  }

  if (await findActive(scope.cityCode, user)) {
    throw new ValidationError({
      message: "Já há uma distribuição em andamento nesta cidade.",
      action: "Espere ela terminar.",
    });
  }

  const plan = distributionRules.propose({
    contracts: scope.awaiting
      .slice(0, distributionRules.maxContracts)
      .map(({ source_code: sourceCode, sent_at: sentAt }) => ({
        source_code: Number(sourceCode),
        sent_at: sentAt.toISOString(),
      })),
    people,
  });

  if (plan.assignments.length === 0) {
    throw new ValidationError({
      message:
        "Ninguém entre os escolhidos tem vaga: todos estão no limite de contratos em conferência.",
      action: "Escolha mais pessoas ou espere alguém terminar uma conferência.",
    });
  }

  const inserted = await database.query({
    text: "INSERT INTO contract_distributions (city_code, requested_by) VALUES ($1, $2) RETURNING id;",
    values: [scope.cityCode, user.id],
  });
  const { id } = inserted.rows[0];
  const skipped = [];
  let created = 0;

  for (const { source_code: sourceCode, assignee } of plan.assignments) {
    try {
      const asked = await contractAction.request(
        {
          source_code: sourceCode,
          action: "assign",
          status_seen: "awaiting",
          assignee,
        },
        user,
        { distributionId: id },
      );

      if (asked.created) {
        created++;
      } else {
        skipped.push({
          source_code: sourceCode,
          message: "O contrato já estava sendo direcionado.",
        });
      }
    } catch (error) {
      if (!(error instanceof ValidationError)) {
        throw error;
      }

      skipped.push({ source_code: sourceCode, message: error.message });
    }
  }

  if (created === 0) {
    await database.query({
      text: "DELETE FROM contract_distributions WHERE id = $1;",
      values: [id],
    });
    throw new ValidationError({
      message: `Nenhum contrato entrou na distribuição. ${skipped[0].message}`,
      action: "Recarregue a página para ver os contratos como estão agora.",
    });
  }

  return { ...(await findById(id, user)), left: plan.left, skipped };
}

// A distribution with each of its contracts: who it goes to and how its action stands. "status" is
// "running" while any action is on its way.
async function findById(id, user) {
  assertSeesAttendants(user);
  const notFound = new NotFoundError({
    message: "Distribuição não encontrada.",
    action: "Verifique se o id da distribuição está certo.",
  });

  if (!UUID.test(String(id))) {
    throw notFound;
  }

  const found = await database.query({
    text: `
      SELECT contract_distributions.id, contract_distributions.created_at,
        (
          SELECT contracts.city_name FROM contracts
          WHERE contracts.city_code = contract_distributions.city_code
            AND contracts.city_name IS NOT NULL
          LIMIT 1
        ) AS city
      FROM contract_distributions
      WHERE contract_distributions.id = $1
        AND ($2::text[] IS NULL OR contract_distributions.city_code = ANY($2::text[]));`,
    values: [id, authorization.visibleCities(user)],
  });

  if (found.rowCount === 0) {
    throw notFound;
  }

  const { rows } = await database.query({
    text: `
      SELECT contract_actions.id, contracts.source_code, contracts.identifier,
        contract_actions.assignee_name, contract_actions.status, contract_actions.result,
        contract_actions.error
      FROM contract_actions
      JOIN contracts ON contracts.id = contract_actions.contract_id
      WHERE contract_actions.distribution_id = $1
      ORDER BY contract_actions.created_at, contracts.source_code;`,
    values: [id],
  });
  const count = (...statuses) =>
    rows.filter(({ status }) => statuses.includes(status)).length;
  const distribution = found.rows[0];

  return {
    id: distribution.id,
    city: distribution.city,
    created_at: distribution.created_at.toISOString(),
    status: count("queued", "running", "waiting") > 0 ? "running" : "done",
    counts: {
      total: rows.length,
      queued: count("queued"),
      running: count("running", "waiting"),
      done: count("done"),
      refused: count("refused"),
      failed: count("failed"),
    },
    actions: rows.map((row) => ({
      ...row,
      source_code: Number(row.source_code),
    })),
  };
}

// The distribution of the city with an action still on its way, or null
async function findActive(cityCode, user) {
  const { rows } = await database.query({
    text: `
      SELECT contract_distributions.id
      FROM contract_distributions
      WHERE contract_distributions.city_code = $1
        AND EXISTS (
          SELECT 1 FROM contract_actions
          WHERE contract_actions.distribution_id = contract_distributions.id
            AND contract_actions.status IN ${ACTIVE}
        )
      ORDER BY contract_distributions.created_at DESC
      LIMIT 1;`,
    values: [cityCode],
  });

  return rows.length > 0 ? await findById(rows[0].id, user) : null;
}

// The city (by its name, as the screens choose it) and, when given, the development, among the
// contracts of the latest reading the user sees: its code, its contracts awaiting review with no action
// on its way, the oldest first, and how many contracts each attendant has in review in all the cities
// the user sees
async function scopeOf(input, user) {
  const city = typeof input?.city === "string" ? input.city.trim() : "";
  const development =
    typeof input?.development === "string" && input.development.trim() !== ""
      ? input.development.trim()
      : null;
  const { rows } = await database.query({
    text: LATEST_CONTRACTS,
    values: [authorization.visibleCities(user)],
  });
  const inCity = rows.filter((row) => row.city_name === city);

  if (city === "" || inCity.length === 0) {
    throw new ValidationError({
      message: "Escolha em city uma cidade com contratos na última leitura.",
      action: "A distribuição é de uma cidade de cada vez.",
    });
  }

  if (
    development !== null &&
    !inCity.some((row) => row.development === development)
  ) {
    throw new ValidationError({
      message:
        "O empreendimento em development não tem contratos nesta cidade.",
    });
  }

  return {
    city,
    cityCode: inCity[0].city_code,
    development,
    awaiting: inCity
      .filter(
        (row) =>
          row.status === "awaiting" &&
          !row.acting &&
          (development === null || row.development === development),
      )
      .sort(
        (first, second) =>
          first.sent_at - second.sent_at ||
          Number(first.source_code) - Number(second.source_code),
      ),
    loads: distributionRules.loadsOf(rows),
  };
}

// Who a distribution may give contracts to: the city's list without the people the worker's settings
// leave out of every distribution, each with how many contracts they have in review
function takersOf(listed, loads) {
  return listed.people
    .filter((person) => person.distributable)
    .map(({ code, name, online, limit, teams }) => ({
      code,
      name,
      online,
      limit,
      teams,
      load: loads.get(distributionRules.nameKey(name)) ?? 0,
    }));
}

// The codes of the people chosen, each once
function chosenCodes(value) {
  const codes = Array.isArray(value) ? value.map(Number) : [];

  if (
    codes.length === 0 ||
    codes.some((code) => !Number.isSafeInteger(code) || code <= 0) ||
    new Set(codes).size !== codes.length
  ) {
    throw new ValidationError({
      message: "Informe em people os códigos de quem vai receber os contratos.",
      action: 'Envie, por exemplo, { "city": "Cidade", "people": [501, 502] }.',
    });
  }

  return codes;
}

function assertSeesAttendants(user) {
  if (!authorization.canSeeReviewers(user)) {
    throw new ForbiddenError({
      message:
        "Sua conta não vê os atendentes, então não pode distribuir os contratos.",
      action: 'Peça a um administrador a permissão "Vê atendentes".',
    });
  }
}

const distribution = {
  preview,
  request,
  findById,
};

export default distribution;
