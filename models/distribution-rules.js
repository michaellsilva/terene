// Handing out the contracts awaiting review of a city among the people who may receive them. No
// database: the page uses it to show the split while the person picks who takes part, and
// models/distribution.js to make it.

// A contract counts against a person's limit while it is in review with them
const LOAD_STATUS = "in_review";
// The most contracts one distribution hands out
const MAX_CONTRACTS = 200;

const collator = new Intl.Collator("pt-BR", { sensitivity: "base" });

// One key for a person's name, however the list of contracts and the list of attendants write it:
// without accents, capitals or doubled spaces
function nameKey(name) {
  return (name ?? "")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLocaleLowerCase("pt-BR");
}

// How many contracts each attendant has in review, by the key of their name: [{ reviewer, status }]
function loadsOf(contracts) {
  const loads = new Map();

  for (const { reviewer, status } of contracts) {
    const key = nameKey(reviewer);

    if (status === LOAD_STATUS && key !== "") {
      loads.set(key, (loads.get(key) ?? 0) + 1);
    }
  }

  return loads;
}

// Why a distribution gives this person of the city's list no contract, or null when it may. As the
// source system's own assignment does, it gives contracts only to who is online; and never to the
// people the worker's settings leave out of every distribution.
function whyNot(person) {
  if (person.distributable === false) {
    return "O assistente escolhido não recebe contratos pela distribuição.";
  }

  if (!person.online) {
    return "O assistente escolhido não está online agora, e a distribuição só manda contrato para quem está online.";
  }

  return null;
}

// The split. contracts: [{ source_code, sent_at }]; people: who takes part, [{ code, name, online,
// load, limit }], with limit null for no limit. Only who may receive (whyNot) takes any. The oldest
// contract goes first, each to whoever has the fewest contracts in review, the ones just given counted,
// among those still under their limit. A tie goes to who received fewer in this round, then by name.
// What nobody has room for is left awaiting.
function propose({ contracts, people }) {
  const takers = people
    .filter((person) => whyNot(person) === null)
    .map((person) => ({ ...person, receives: 0 }));
  const assignments = [];
  const left = [];
  const total = (person) => person.load + person.receives;
  const ordered = [...contracts].sort(
    (first, second) =>
      Date.parse(first.sent_at) - Date.parse(second.sent_at) ||
      first.source_code - second.source_code,
  );

  for (const { source_code: sourceCode } of ordered) {
    const [next] = takers
      .filter((person) => person.limit === null || total(person) < person.limit)
      .sort(
        (first, second) =>
          total(first) - total(second) ||
          first.receives - second.receives ||
          collator.compare(first.name, second.name) ||
          first.code - second.code,
      );

    if (!next) {
      left.push(sourceCode);
      continue;
    }

    next.receives++;
    assignments.push({ source_code: sourceCode, assignee: next.code });
  }

  return {
    assignments,
    left,
    people: takers.map(({ code, receives }) => ({ code, receives })),
  };
}

const distributionRules = {
  loadStatus: LOAD_STATUS,
  maxContracts: MAX_CONTRACTS,
  nameKey,
  loadsOf,
  whyNot,
  propose,
};

export default distributionRules;
