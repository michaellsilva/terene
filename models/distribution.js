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

// The contracts awaiting review of one or more cities handed out among the people who may receive them, at
// a person's request: who takes part and which cities are the person's choice, among who is online and
// reviewing, and the split is the one of models/distribution-rules.js. Each contract becomes a
// "Direcionar atendimento" of its own (models/contract-action.js), which the worker does one at a time: it
// reads the contract again, writes once and reads it once more. Nothing is written without
// SOURCE_WRITES=on in the worker. Before the split, the screen has the worker read the queue and the lists
// again (models/review-queue.js, for_distribution).
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const EXAMPLE =
  'Envie, por exemplo, { "cities": ["Cidade"], "people": [501, 502] }.';

const collator = new Intl.Collator("pt-BR", { sensitivity: "base" });

const ACTIVE = "('queued', 'running', 'waiting')";

const LATEST_READING =
  "SELECT id FROM readings WHERE status = 'done' ORDER BY finished_at DESC LIMIT 1";

// The contracts of the latest reading in the cities the user sees, with what the split needs.
// "acting": a contract with an action on its way, which a distribution leaves alone.
const LATEST_CONTRACTS = `
  SELECT contracts.source_code, contracts.city_code, contracts.city_name, contracts.development,
    contracts.identifier, contracts.status, contracts.sent_at, contracts.returned_from,
    contracts.returned_from_code,
    EXISTS (
      SELECT 1 FROM contract_actions
      WHERE contract_actions.contract_id = contracts.id AND contract_actions.status IN ${ACTIVE}
    ) AS acting
  FROM contracts
  WHERE contracts.last_reading_id = (${LATEST_READING})
    AND contracts.status <> 'cancelled'
    AND contracts.city_name IS NOT NULL
    AND ($1::text[] IS NULL OR contracts.city_code = ANY($1::text[]));
`;

// What counts against each attendant's limit, in every city the Terene follows: the source counts them
// all, so the cities the user does not see are in the number too, and nothing else of them comes out. The
// contracts being directed to someone right now count as theirs already.
const LOADS = `
  SELECT contracts.reviewer, contracts.reviewer_code, contracts.status
  FROM contracts
  WHERE contracts.last_reading_id = (${LATEST_READING}) AND contracts.status = $1
  UNION ALL
  SELECT contract_actions.assignee_name, contract_actions.assignee_code, $1
  FROM contract_actions
  JOIN contracts ON contracts.id = contract_actions.contract_id
  WHERE contract_actions.action = 'assign' AND contract_actions.status IN ${ACTIVE}
    AND contracts.status = 'awaiting';
`;

// What the screen needs to propose a split. Of the cities given by name in input.cities, or of every city
// the user sees with contracts awaiting review: each one with how many it has and when its list of who may
// receive was read (null: never); their contracts awaiting review (of the development, when one is chosen
// in a single city), the oldest first, with who had each one that came back to the queue; and who a
// distribution may give them to, each with whether they are online and reviewing (only who is receives),
// how many contracts they have in review, their limit, their teams and the cities they receive from.
// "attendants" is null until the worker reads one of the lists; "active" is a distribution of one of the
// cities still on its way.
async function preview(input, user) {
  assertSeesAttendants(user);
  const scope = await scopeOf(input, user);

  return {
    cities: scope.cities.map(({ code, name }) => ({
      name,
      contracts: scope.awaiting.filter(({ city_code }) => city_code === code)
        .length,
      attendants_read_at: scope.lists.get(code)?.read_at ?? null,
    })),
    development: scope.development,
    contracts: scope.awaiting.map((row) => ({
      source_code: Number(row.source_code),
      city: row.city_name,
      development: row.development,
      identifier: row.identifier,
      ...contract.unitOf(row.identifier),
      sent_at: row.sent_at.toISOString(),
      returned_from: returnedFrom(row),
    })),
    attendants:
      scope.lists.size > 0
        ? {
            // The oldest of the lists
            read_at: [...scope.lists.values()]
              .map((list) => list.read_at)
              .sort()[0],
            people: scope.people,
          }
        : null,
    active: await findActive(scope.reach, user),
  };
}

// Hands out the contracts awaiting review of the cities among the people chosen ({ cities: [names],
// development, people: [codes] }) and gives each one to the worker as an action: the oldest ones, up to
// the most a distribution takes. Returns the distribution as findById does, with "left" (the contracts
// nobody could take, with why) and "skipped" (the ones that could not enter, with why).
async function request(input, user) {
  assertSeesAttendants(user);
  const chosen = chosenCodes(input?.people);

  // Never every city because the list was forgotten
  if (!Array.isArray(input?.cities) || input.cities.length === 0) {
    throw new ValidationError({
      message: "Informe em cities as cidades da distribuição.",
      action: EXAMPLE,
    });
  }

  const scope = await scopeOf(input, user);

  if (scope.awaiting.length === 0) {
    throw new ValidationError({
      message: "Não há contrato aguardando conferência para distribuir.",
      action: "Recarregue a página para ver os contratos como estão agora.",
    });
  }

  const several = scope.cities.length > 1;

  if (scope.lists.size === 0) {
    throw new ValidationError({
      message: `A lista de quem pode receber os contratos ${several ? "destas cidades" : "desta cidade"} ainda não foi lida.`,
      action: "Abra o Distribuir de novo para o Terene ler a lista.",
    });
  }

  const people = scope.people.filter(({ code }) => chosen.includes(code));
  const refusal =
    people.length !== chosen.length
      ? `não está na lista do grupo de conferência ${several ? "destas cidades" : "da cidade"}.`
      : people.some((person) => !person.reviewing)
        ? "foi marcado como quem não está conferindo."
        : people.some((person) => !person.online)
          ? "não está online, e a distribuição só manda contrato para quem está online."
          : null;

  if (refusal) {
    throw new ValidationError({
      message: `Alguém entre os escolhidos ${refusal}`,
      action: "Abra o Distribuir de novo para ler a lista.",
    });
  }

  if (
    await findActive(
      scope.cities.map(({ code }) => code),
      user,
    )
  ) {
    throw new ValidationError({
      message: `Já há uma distribuição em andamento ${several ? "numa destas cidades" : "nesta cidade"}.`,
      action: "Espere ela terminar.",
    });
  }

  const plan = distributionRules.propose({
    contracts: scope.awaiting
      .slice(0, distributionRules.maxContracts)
      .map((row) => ({
        source_code: Number(row.source_code),
        city: row.city_name,
        sent_at: row.sent_at.toISOString(),
        returned_from: returnedFrom(row),
      })),
    people,
  });

  if (plan.assignments.length === 0) {
    throw new ValidationError(nobodyTakes(plan.left));
  }

  const inserted = await database.query({
    text: "INSERT INTO contract_distributions (city_codes, requested_by) VALUES ($1, $2) RETURNING id;",
    values: [scope.cities.map(({ code }) => code), user.id],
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

// A distribution with each of its contracts in the cities the user sees: who it goes to, how its action
// stands and whether it is awaiting review again after it was given ("returned"). "status" is "running"
// while any action is on its way.
async function findById(id, user) {
  assertSeesAttendants(user);
  const notFound = new NotFoundError({
    message: "Distribuição não encontrada.",
    action: "Verifique se o id da distribuição está certo.",
  });

  if (!UUID.test(String(id))) {
    throw notFound;
  }

  const visible = authorization.visibleCities(user);
  const found = await database.query({
    text: `
      SELECT contract_distributions.id, contract_distributions.created_at,
        ARRAY(
          SELECT DISTINCT contracts.city_name::text FROM contracts
          WHERE contracts.city_code = ANY(contract_distributions.city_codes)
            AND contracts.city_name IS NOT NULL
            AND ($2::text[] IS NULL OR contracts.city_code = ANY($2::text[]))
        ) AS cities
      FROM contract_distributions
      WHERE contract_distributions.id = $1
        AND ($2::text[] IS NULL OR contract_distributions.city_codes && $2::text[]);`,
    values: [id, visible],
  });

  if (found.rowCount === 0) {
    throw notFound;
  }

  const { rows } = await database.query({
    text: `
      SELECT contract_actions.id, contracts.source_code, contracts.city_name AS city,
        contracts.identifier, contract_actions.assignee_name, contract_actions.status,
        contract_actions.result, contract_actions.error,
        contract_actions.status = 'done' AND contracts.status = 'awaiting' AS returned
      FROM contract_actions
      JOIN contracts ON contracts.id = contract_actions.contract_id
      WHERE contract_actions.distribution_id = $1
        AND ($2::text[] IS NULL OR contracts.city_code = ANY($2::text[]))
      ORDER BY contract_actions.created_at, contracts.source_code;`,
    values: [id, visible],
  });
  const count = (...statuses) =>
    rows.filter(({ status }) => statuses.includes(status)).length;
  const distribution = found.rows[0];

  return {
    id: distribution.id,
    cities: distribution.cities.sort(collator.compare),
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

// The latest distribution of any of those cities with an action still on its way, or null
async function findActive(cityCodes, user) {
  const { rows } = await database.query({
    text: `
      SELECT contract_distributions.id
      FROM contract_distributions
      WHERE contract_distributions.city_codes && $1::text[]
        AND EXISTS (
          SELECT 1 FROM contract_actions
          WHERE contract_actions.distribution_id = contract_distributions.id
            AND contract_actions.status IN ${ACTIVE}
        )
      ORDER BY contract_distributions.created_at DESC
      LIMIT 1;`,
    values: [cityCodes],
  });

  return rows.length > 0 ? await findById(rows[0].id, user) : null;
}

// What a distribution is about, among the contracts of the latest reading the user sees: its cities
// (input.cities, by name as the screens choose them, or every one with contracts to hand out) and, when
// given, the development of the only one; their contracts awaiting review with no action on their way, the
// oldest first; the lists of who may receive, by the city's code, and the people in them. "reach" is the
// codes of the cities whose distributions matter: with no city chosen, all the user sees, even one whose
// contracts are all being handed out.
async function scopeOf(input, user) {
  const names = [...new Set(input?.cities ?? [])];
  const development =
    typeof input?.development === "string" && input.development.trim() !== ""
      ? input.development.trim()
      : null;
  const { rows } = await database.query({
    text: LATEST_CONTRACTS,
    values: [authorization.visibleCities(user)],
  });
  const known = [
    ...new Map(
      rows.map((row) => [
        row.city_name,
        { code: row.city_code, name: row.city_name },
      ]),
    ).values(),
  ].sort((first, second) => collator.compare(first.name, second.name));

  if (names.some((name) => !known.some((city) => city.name === name))) {
    throw new ValidationError({
      message: "Escolha em cities só cidades com contratos na última leitura.",
      action: EXAMPLE,
    });
  }

  if (development !== null && names.length !== 1) {
    throw new ValidationError({
      message:
        "Para distribuir os contratos de um empreendimento, escolha só a cidade dele.",
    });
  }

  if (
    development !== null &&
    !rows.some(
      (row) => row.city_name === names[0] && row.development === development,
    )
  ) {
    throw new ValidationError({
      message:
        "O empreendimento em development não tem contratos nesta cidade.",
    });
  }

  const inScope = known.filter(
    ({ name }) => names.length === 0 || names.includes(name),
  );
  const awaiting = rows
    .filter(
      (row) =>
        row.status === "awaiting" &&
        !row.acting &&
        inScope.some(({ code }) => code === row.city_code) &&
        (development === null || row.development === development),
    )
    .sort(
      (first, second) =>
        first.sent_at - second.sent_at ||
        Number(first.source_code) - Number(second.source_code),
    );
  const cities =
    names.length > 0
      ? inScope
      : inScope.filter(({ code }) =>
          awaiting.some((row) => row.city_code === code),
        );
  const [lists, loads] = await Promise.all([
    attendants.ofCities(
      cities.map(({ code }) => code),
      { limits: true },
    ),
    database.query({ text: LOADS, values: [distributionRules.loadStatus] }),
  ]);

  return {
    cities,
    reach: inScope.map(({ code }) => code),
    development,
    awaiting,
    lists,
    people: takersOf(cities, lists, distributionRules.loadsOf(loads.rows)),
  };
}

// Who a distribution may give contracts to: the people of the cities' lists without the ones the worker's
// settings leave out of every distribution, each once, by their code, with the cities that list them and
// how many contracts they have in review (loadOf). What two lists say of the same person is taken from the
// newest. The ones who cannot receive now (offline, not reviewing) come last.
function takersOf(cities, lists, loadOf) {
  const people = new Map();
  const read = cities
    .filter(({ code }) => lists.has(code))
    .sort((first, second) =>
      lists.get(first.code).read_at < lists.get(second.code).read_at ? -1 : 1,
    );

  for (const city of read) {
    for (const person of lists.get(city.code).people) {
      if (!person.distributable) {
        continue;
      }

      const known = people.get(person.code);

      people.set(person.code, {
        code: person.code,
        name: person.name,
        online: person.online,
        reviewing: person.reviewing,
        limit: person.limit ?? known?.limit ?? null,
        teams: [...new Set([...(known?.teams ?? []), ...person.teams])],
        cities: [...(known?.cities ?? []), city.name].sort(collator.compare),
        load: loadOf(person),
      });
    }
  }

  const last = (person) => (distributionRules.whyNot(person) === null ? 0 : 1);

  return [...people.values()].sort(
    (first, second) =>
      last(first) - last(second) ||
      collator.compare(first.name, second.name) ||
      first.code - second.code,
  );
}

// Who had a contract that came back to the queue, or null
function returnedFrom(row) {
  return row.returned_from === null
    ? null
    : {
        code:
          row.returned_from_code === null
            ? null
            : Number(row.returned_from_code),
        name: row.returned_from,
      };
}

// Why no contract at all found someone to take it
function nobodyTakes(left) {
  const every = (reason) => left.every((item) => item.reason === reason);

  if (every(distributionRules.left.returned)) {
    return {
      message:
        "Entre os escolhidos, só tem vaga quem já esteve com estes contratos, e um contrato não volta sozinho para a mesma pessoa.",
      action: "Escolha mais pessoas, ou direcione o contrato pelo menu dele.",
    };
  }

  if (every(distributionRules.left.nobody)) {
    return {
      message:
        "Nenhum dos escolhidos recebe contratos das cidades com contratos aguardando.",
      action: "Escolha quem está na lista dessas cidades.",
    };
  }

  return {
    message:
      "Ninguém entre os escolhidos tem vaga: todos estão no limite de contratos em conferência.",
    action: "Escolha mais pessoas ou espere alguém terminar uma conferência.",
  };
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
      action: EXAMPLE,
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
