import authorization from "#models/authorization.js";
import contract from "#models/contract.js";
import contractStatus from "#models/contract-status.js";
import integrationStatus from "#models/integration-status.js";
import pendencyKind from "#models/pendency-kind.js";
import readingPosition from "#models/reading-position.js";
import signatureStatus from "#models/signature-status.js";
import signature from "#models/signature.js";

// The reports the team used to make by hand from the latest reading, in the cities the user sees:
// - the summary: how many contracts in each status, day by day of sending, and per attendant and broker;
// - the pendências per broker: what each broker's contracts with a pendência wait for, and for how long;
// - the approved contracts without signatures: the ones in Aprovado or Aprovado com pendência never sent
//   to sign or still lacking the broker's or the buyer's signature, per broker;
// - the approved day by day: how many were approved, how many are in the ERP, and the ones that are not.
// Only what the lists already show: no client's name nor any other personal field. All of them start
// at the launch of each city (SOURCE_LAUNCH_DATES, kept in the reading's cities): a contract sent before its
// city's launch date stays out, and a city without one keeps all of its contracts.

// A day is a day in Brasília, as on the screens (components/format.js)
const TIME_ZONE = "America/Sao_Paulo";
const dayFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone: TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
// The newest sending days offered as filters and drawn day by day
const DAYS_SHOWN = 7;
const MS_PER_DAY = 86_400_000;
const STATUSES = contractStatus.list.filter((status) => !status.outOfTotals);
// The approved contracts, with a pendência or not: at this stage a missing signature needs attention
const APPROVED = ["approved", "approved_with_pending"];
// What an approved contract may still lack, the most common first. "missing_broker" is only in the
// contracts the sweeps read before the broker counted as signed after the buyer.
const LACKING = ["missing_buyer", "not_sent", "missing_both", "missing_broker"];

const collator = new Intl.Collator("pt-BR", {
  sensitivity: "base",
  numeric: true,
});

// day: "2026-12-01" keeps the contracts sent that day; a day without contracts falls back to all of them
async function summarize({
  user,
  city = null,
  development = null,
  day = null,
} = {}) {
  const { reading, contracts } = await contract.findLatest(user);
  const place = contract.narrow(sinceLaunch(contracts, reading), {
    city,
    development,
  });
  const sentOn = groupByDay(place.contracts);
  const chosenDay = sentOn.has(day) ? day : null;
  const scope = chosenDay ? sentOn.get(chosenDay) : place.contracts;
  const newest = [...sentOn.keys()].slice(0, DAYS_SHOWN);
  const shownDays =
    chosenDay && !newest.includes(chosenDay) ? [...newest, chosenDay] : newest;

  return {
    reading: positionOf(reading, place, user),
    cities: place.cities,
    city: place.city,
    developments: place.developments,
    development: place.development,
    // Of the place on every day, and of the chosen day
    place_total: place.contracts.length,
    days: shownDays.map((date) => ({ date, total: sentOn.get(date).length })),
    day: chosenDay,
    total: scope.length,
    statuses: countStatuses(scope),
    // Oldest first, as a chart reads; only when no day is chosen
    by_day: chosenDay
      ? []
      : newest.toReversed().map((date) => ({
          date,
          ...countGroup(sentOn.get(date)),
        })),
    // Only to who may see the attendants ("Vê atendentes")
    ...(authorization.canSeeReviewers(user) && {
      by_reviewer: groupByName(scope, (item) => item.reviewer),
    }),
    by_broker: groupByName(scope, (item) => item.broker),
  };
}

// The contracts with a pendência (Com pendência and Aprovado com pendência) per broker, the brokers with
// the most first, and each one's contracts from the one open the longest
async function pendencies({ user, city = null, development = null } = {}) {
  const { reading, contracts } = await contract.findLatest(user);
  const place = contract.narrow(
    sinceLaunch(contracts, reading).filter((item) => item.pendency !== null),
    { city, development },
  );
  const readOn = reading ? dayOf(reading.finished_at) : null;

  const rows = place.contracts.map((item) => {
    const since = pendencyKind.openSince(item.pendency.items);

    return {
      source_code: item.source_code,
      city: item.city,
      development: item.development,
      identifier: item.identifier,
      block: item.block,
      lot: item.lot,
      broker: item.broker,
      ...reviewerOf(item),
      status: item.status,
      kind: pendencyKind.classify(item.pendency.items),
      open_since: since,
      open_days: since ? Math.max(0, daysBetween(dayOf(since), readOn)) : null,
      pendency: item.pendency,
    };
  });

  const brokers = new Map();

  for (const row of rows) {
    const broker = brokers.get(row.broker) ?? {
      name: row.broker,
      total: 0,
      kinds: emptyKinds(),
      oldest_days: null,
      contracts: [],
    };
    broker.total++;
    broker.kinds[row.kind]++;
    if (row.open_days !== null) {
      broker.oldest_days = Math.max(broker.oldest_days ?? 0, row.open_days);
    }
    broker.contracts.push(row);
    brokers.set(row.broker, broker);
  }

  for (const broker of brokers.values()) {
    broker.contracts.sort(
      (first, second) =>
        (second.open_days ?? -1) - (first.open_days ?? -1) ||
        contract.byUnit(first, second),
    );
  }

  return {
    reading: positionOf(reading, place, user),
    cities: place.cities,
    city: place.city,
    developments: place.developments,
    development: place.development,
    total: rows.length,
    kinds: countKinds(rows),
    statuses: countStatuses(rows),
    brokers: [...brokers.values()].sort(
      (first, second) =>
        Number(first.name === null) - Number(second.name === null) ||
        second.total - first.total ||
        (second.oldest_days ?? -1) - (first.oldest_days ?? -1) ||
        collator.compare(first.name ?? "", second.name ?? ""),
    ),
  };
}

// The approved contracts and where their signatures stand: the ones lacking the broker's or the
// buyer's per broker, the most first, and each broker's contracts by what they lack
async function signatures({ user, city = null, development = null } = {}) {
  const [{ reading, contracts }, sweeps] = await Promise.all([
    contract.findLatest(user),
    signature.findLatest(),
  ]);
  const place = contract.narrow(
    sinceLaunch(contracts, reading).filter((item) =>
      APPROVED.includes(item.status),
    ),
    { city, development },
  );
  const counts = new Map();
  const brokers = new Map();

  for (const item of place.contracts) {
    const state = signatureStatus.find(item.signature.state).id;
    counts.set(state, (counts.get(state) ?? 0) + 1);

    const broker = brokers.get(item.broker) ?? {
      name: item.broker,
      total: 0,
      approved: 0,
      states: Object.fromEntries(LACKING.map((id) => [id, 0])),
      contracts: [],
    };
    broker.approved++;

    if (LACKING.includes(state)) {
      broker.total++;
      broker.states[state]++;
      broker.contracts.push({
        source_code: item.source_code,
        city: item.city,
        development: item.development,
        identifier: item.identifier,
        block: item.block,
        lot: item.lot,
        ...reviewerOf(item),
        status: item.status,
        state,
      });
    }

    brokers.set(item.broker, broker);
  }

  for (const broker of brokers.values()) {
    broker.contracts.sort(
      (first, second) =>
        LACKING.indexOf(first.state) - LACKING.indexOf(second.state) ||
        contract.byUnit(first, second),
    );
  }

  const count = (id) => counts.get(id) ?? 0;

  return {
    reading: positionOf(reading, place, user),
    // When the latest sweep of the signatures finished
    checked_at: sweeps.latestDone?.finished_at ?? null,
    cities: place.cities,
    city: place.city,
    developments: place.developments,
    development: place.development,
    approved: place.contracts.length,
    total: LACKING.reduce((sum, id) => sum + count(id), 0),
    lacking: LACKING.map((id) => signatureStatus.find(id))
      .filter(({ id }) => id !== "missing_broker" || count(id) > 0)
      .map(({ id, label, color, hint }) => ({
        id,
        label,
        color,
        hint,
        count: count(id),
      })),
    // Signed by the broker and the buyer: waiting only for the company, or finished
    signed: {
      total: count("company_only") + count("signed"),
      company_only: count("company_only"),
      finished: count("signed"),
    },
    // Never read, or the detail of the request was refused
    unchecked: count("unchecked") + count("unavailable"),
    brokers: [...brokers.values()]
      .filter(({ total }) => total > 0)
      .sort(
        (first, second) =>
          Number(first.name === null) - Number(second.name === null) ||
          second.total - first.total ||
          collator.compare(first.name ?? "", second.name ?? ""),
      ),
  };
}

// The approved contracts by the day of the approval, in all and per city, and the ones that are not in the
// ERP, the ones approved the longest ago first. The day is of the status the contract is in now: one
// approved with a pendência and later without it counts on the day of the second approval.
// day: "2026-12-01" keeps the ones approved that day; a day without any falls back to all of them.
async function approvals({
  user,
  city = null,
  development = null,
  day = null,
} = {}) {
  const [{ reading, contracts }, sweeps] = await Promise.all([
    contract.findLatest(user),
    signature.findLatest(),
  ]);
  const place = contract.narrow(
    sinceLaunch(contracts, reading).filter((item) =>
      APPROVED.includes(item.status),
    ),
    { city, development },
  );
  const approvedOn = groupByDay(
    place.contracts.filter((item) => item.approved_at !== null),
    (item) => item.approved_at,
  );
  const chosenDay = approvedOn.has(day) ? day : null;
  const scope = chosenDay ? approvedOn.get(chosenDay) : place.contracts;
  const newest = [...approvedOn.keys()].slice(0, DAYS_SHOWN);
  const shownDays =
    chosenDay && !newest.includes(chosenDay) ? [...newest, chosenDay] : newest;
  const cities = new Map();

  for (const item of scope) {
    cities.set(item.city, [...(cities.get(item.city) ?? []), item]);
  }

  return {
    reading: positionOf(reading, place, user),
    // When the latest sweep, which sees the integrations before the signatures, started
    checked_at: sweeps.latestDone?.started_at ?? null,
    // Whether the integration of any approved contract of the place was seen
    checked: place.contracts.some(
      (item) => item.integration.state !== "unchecked",
    ),
    cities: place.cities,
    city: place.city,
    developments: place.developments,
    development: place.development,
    // Of the place on every day, and of the chosen day
    place_total: place.contracts.length,
    days: shownDays.map((date) => ({
      date,
      total: approvedOn.get(date).length,
    })),
    day: chosenDay,
    ...countIntegrations(scope),
    // The source system did not say when they were approved: in the total, and in no day
    undated: scope.filter((item) => item.approved_at === null).length,
    // Oldest first, as a chart reads; only when no day is chosen
    by_day: chosenDay
      ? []
      : newest.toReversed().map((date) => ({
          date,
          ...countIntegrations(approvedOn.get(date)),
        })),
    // The cities with the most to send first, each with its contracts out of the ERP
    by_city: [...cities.entries()]
      .map(([name, items]) => ({
        name,
        ...countIntegrations(items),
        contracts: items
          .filter((item) =>
            integrationStatus.missing.includes(item.integration.state),
          )
          .sort(
            (first, second) =>
              Number(first.approved_at === null) -
                Number(second.approved_at === null) ||
              (first.approved_at ?? "").localeCompare(
                second.approved_at ?? "",
              ) ||
              contract.byUnit(first, second),
          )
          .map((item) => ({
            source_code: item.source_code,
            development: item.development,
            identifier: item.identifier,
            broker: item.broker,
            ...reviewerOf(item),
            status: item.status,
            approved_at: item.approved_at,
            signature: item.signature.state,
            integration: item.integration.state,
          })),
      }))
      .sort(
        (first, second) =>
          second.missing - first.missing ||
          collator.compare(first.name ?? "", second.name ?? ""),
      ),
  };
}

// How many of the approved are in the ERP, are not ("undone" among them) and were not checked yet
function countIntegrations(contracts) {
  const count = (states) =>
    contracts.filter((item) => states.includes(item.integration.state)).length;

  return {
    total: contracts.length,
    integrated: count(["integrated"]),
    missing: count(integrationStatus.missing),
    undone: count(["undone"]),
    unchecked: count(["unchecked"]),
  };
}

// The attendant, when the contract has it: models/contract.js leaves it out for who may not see it
function reviewerOf(item) {
  return "reviewer" in item ? { reviewer: item.reviewer } : {};
}

// The contracts sent on or after their city's launch date
function sinceLaunch(contracts, reading) {
  const launches = launchDates(reading);

  return contracts.filter((item) => {
    const date = launches.get(item.city);
    return !date || dayOf(item.sent_at) >= date;
  });
}

// The launch date of each city of the reading, by its name
function launchDates(reading) {
  return new Map(
    (reading?.cities ?? [])
      .filter((city) => city.name && city.launch_date)
      .map((city) => [city.name, city.launch_date]),
  );
}

// The reading the report comes from. Its finished_at is when the contracts shown were read: of the city
// chosen, or the oldest time of the user's cities (models/reading-position.js).
function positionOf(reading, place, user) {
  return reading
    ? {
        id: reading.id,
        finished_at: readingPosition.positionOf(reading, (city) =>
          place.city
            ? city.name === place.city
            : authorization.canSeeCity(user, city.code),
        ),
      }
    : null;
}

// Newest day first, each with its contracts: by the day of sending, or of another moment of theirs
function groupByDay(contracts, momentOf = (item) => item.sent_at) {
  const days = new Map();

  for (const item of contracts) {
    const day = dayOf(momentOf(item));
    days.set(day, [...(days.get(day) ?? []), item]);
  }

  return new Map(
    [...days.entries()].sort(([first], [second]) =>
      second.localeCompare(first),
    ),
  );
}

// The statuses the contracts have, in the order of the screens: { id, label, color, count }
function countStatuses(contracts) {
  const { counts } = countGroup(contracts);

  return STATUSES.filter((status) => counts[status.id] > 0).map((status) => ({
    id: status.id,
    label: status.label,
    color: status.color,
    count: counts[status.id],
  }));
}

function countGroup(contracts) {
  const counts = {};

  for (const item of contracts) {
    counts[item.status] = (counts[item.status] ?? 0) + 1;
  }

  return { total: contracts.length, counts };
}

// Per attendant or broker, the most contracts first; the contracts without a name last
function groupByName(contracts, nameOf) {
  const groups = new Map();

  for (const item of contracts) {
    const name = nameOf(item);
    groups.set(name, [...(groups.get(name) ?? []), item]);
  }

  return [...groups.entries()]
    .map(([name, items]) => ({ name, ...countGroup(items) }))
    .sort(
      (first, second) =>
        Number(first.name === null) - Number(second.name === null) ||
        second.total - first.total ||
        collator.compare(first.name ?? "", second.name ?? ""),
    );
}

function emptyKinds() {
  return Object.fromEntries(pendencyKind.list.map((kind) => [kind.id, 0]));
}

function countKinds(rows) {
  const kinds = emptyKinds();

  for (const row of rows) {
    kinds[row.kind]++;
  }

  return kinds;
}

// "2026-12-01", the day in Brasília
function dayOf(instant) {
  return dayFormat.format(new Date(instant));
}

function daysBetween(from, to) {
  return Math.round((Date.parse(to) - Date.parse(from)) / MS_PER_DAY);
}

const report = {
  approvals,
  signatures,
  summarize,
  pendencies,
};

export default report;
