// Handing out the contracts awaiting review among the people who may receive them. No database: the page
// uses it to show the split while the person picks who takes part, and models/distribution.js to make it.

// A contract counts against a person's limit while it is in review with them
const LOAD_STATUS = "in_review";
// The most contracts one distribution hands out
const MAX_CONTRACTS = 200;

// Why a contract is left awaiting, in what the split gives back
const LEFT = {
  // Whoever could take it is at their limit
  noRoom: "no_room",
  // The only one with room is who it came back from
  returned: "returned",
  // Nobody chosen may receive a contract of its city
  nobody: "nobody",
};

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

// Counts how many contracts each attendant has in review: [{ reviewer, reviewer_code, status }] gives a
// function of a person ({ code, name }). It counts by the attendant's code, which two accounts with the
// same name do not share. A contract without one, because the profile does not read it or because it was
// saved before it did, counts by the name, for every account that has it.
function loadsOf(contracts) {
  const byCode = new Map();
  const byName = new Map();
  const add = (map, key) => map.set(key, (map.get(key) ?? 0) + 1);

  for (const { reviewer, reviewer_code: code, status } of contracts) {
    if (status !== LOAD_STATUS) {
      continue;
    }

    if (code !== null && code !== undefined) {
      add(byCode, Number(code));
    } else if (nameKey(reviewer) !== "") {
      add(byName, nameKey(reviewer));
    }
  }

  return ({ code, name }) =>
    (byCode.get(code) ?? 0) + (byName.get(nameKey(name)) ?? 0);
}

// Why a distribution gives this person no contract, or null when it may. As the source system's own
// assignment does, it gives contracts only to who is online; and never to the people an administrator
// marked as not reviewing, nor to the ones the worker's settings leave out of every distribution.
function whyNot(person) {
  if (person.distributable === false) {
    return "O assistente escolhido não recebe contratos pela distribuição.";
  }

  if (person.reviewing === false) {
    return "O assistente escolhido foi marcado como quem não está conferindo.";
  }

  if (!person.online) {
    return "O assistente escolhido não está online agora, e a distribuição só manda contrato para quem está online.";
  }

  return null;
}

// Whether the contract came back to the queue from this person. By the code when both have it: another
// account with the same name is someone else.
function cameBackFrom(person, returnedFrom) {
  if (!returnedFrom) {
    return false;
  }

  return returnedFrom.code !== null && returnedFrom.code !== undefined
    ? returnedFrom.code === person.code
    : nameKey(returnedFrom.name) === nameKey(person.name);
}

// The split. contracts: [{ source_code, sent_at, city, returned_from }]; people: who takes part, [{ code,
// name, online, load, limit, cities }], with limit null for no limit and cities the ones whose contracts
// the person may receive. Only who may receive (whyNot) takes any, and never a contract that came back to
// the queue from them. The oldest contract goes first, whatever its city, each to whoever has the fewest
// contracts in review, the ones just given counted, among those still under their limit: the limit is
// one for all the cities. A tie goes to who received fewer in this round, then by name. What nobody can
// take is left awaiting, with why.
function propose({ contracts, people }) {
  const takers = people
    .filter((person) => whyNot(person) === null)
    .map((person) => ({ ...person, receives: 0, by_city: {} }));
  const assignments = [];
  const left = [];
  const total = (person) => person.load + person.receives;
  const ordered = [...contracts].sort(
    (first, second) =>
      Date.parse(first.sent_at) - Date.parse(second.sent_at) ||
      first.source_code - second.source_code,
  );

  for (const contract of ordered) {
    const { source_code: sourceCode, city } = contract;
    const inCity = takers.filter((person) => person.cities.includes(city));
    const withRoom = inCity.filter(
      (person) => person.limit === null || total(person) < person.limit,
    );
    const [next] = withRoom
      .filter((person) => !cameBackFrom(person, contract.returned_from))
      .sort(
        (first, second) =>
          total(first) - total(second) ||
          first.receives - second.receives ||
          collator.compare(first.name, second.name) ||
          first.code - second.code,
      );

    if (!next) {
      left.push({
        source_code: sourceCode,
        reason:
          inCity.length === 0
            ? LEFT.nobody
            : withRoom.length === 0
              ? LEFT.noRoom
              : LEFT.returned,
      });
      continue;
    }

    next.receives++;
    next.by_city[city] = (next.by_city[city] ?? 0) + 1;
    assignments.push({ source_code: sourceCode, assignee: next.code });
  }

  return {
    assignments,
    left,
    people: takers.map(({ code, receives, by_city }) => ({
      code,
      receives,
      by_city,
    })),
  };
}

const distributionRules = {
  loadStatus: LOAD_STATUS,
  maxContracts: MAX_CONTRACTS,
  left: LEFT,
  nameKey,
  loadsOf,
  whyNot,
  propose,
};

export default distributionRules;
