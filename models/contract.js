import database from "#infra/database.js";
import { ValidationError } from "#infra/errors.js";
import authorization from "#models/authorization.js";
import calendar from "#models/calendar.js";
import contractStatus from "#models/contract-status.js";
import integrationStatus from "#models/integration-status.js";
import pendency from "#models/pendency.js";
import readingPosition from "#models/reading-position.js";
import reviewQueue from "#models/review-queue.js";
import signatureStatus from "#models/signature-status.js";
import signature from "#models/signature.js";

// The contracts of the latest reading, one status at a time, of one city and development or of all
// the cities the user sees, with what the team needs to find and chase each one: block and lot, broker and attendant. The client's name and every other personal field stay
// out of the list. Approved contracts also carry where their signatures stand, since when they are
// approved and whether they were sent to the ERP, and contracts with a pendência what their chat says is
// still open. The ones in the review queue carry how many days they have waited, the oldest first.
const SIGNED_STATUSES = new Set(
  contractStatus.list
    .filter((status) => status.withSignature)
    .map((status) => status.id),
);
const INTEGRATED_STATUSES = new Set(
  contractStatus.list
    .filter((status) => status.withIntegration)
    .map((status) => status.id),
);
// The approved list opens on the contracts still lacking a signature; the others on all of them
const DEFAULT_STATUS = "approved";
const ALL_SIGNATURES = "all";
// "QD 032 LT 008", as the external system writes the unit
const UNIT = /^QD\s*(\S+)\s+LT\s*(\S+)$/i;

const LATEST_CONTRACTS = `
  SELECT
    contracts.source_code, contracts.city_name, contracts.development, contracts.identifier,
    contracts.broker,
    contracts.reviewer, contracts.returned_from, contracts.status, contracts.status_since,
    contracts.sent_at,
    contracts.refreshed_at,
    contract_integrations.state AS integration_state,
    contract_integrations.checked_at AS integration_checked_at,
    contract_signatures.state AS signature_state, contract_signatures.error AS signature_error,
    contract_signatures.checked_at AS signature_checked_at,
    contract_pendencies.items AS pendency_items, contract_pendencies.automatic AS pendency_automatic,
    contract_pendencies.last_message AS pendency_last_message,
    contract_pendencies.read_at AS pendency_read_at, contract_pendencies.error AS pendency_error,
    contract_pendencies.checked_at AS pendency_checked_at
  FROM contracts
  LEFT JOIN contract_signatures ON contract_signatures.contract_id = contracts.id
  LEFT JOIN contract_pendencies ON contract_pendencies.contract_id = contracts.id
  LEFT JOIN contract_integrations ON contract_integrations.contract_id = contracts.id
  WHERE contracts.last_reading_id = $1 AND contracts.status <> 'cancelled'
    AND ($2::text[] IS NULL OR contracts.city_code = ANY($2::text[]));
`;

const PENDING_SIGNATURES = `
  SELECT contracts.city_name AS city, contracts.development, count(*)::integer AS count
  FROM contracts
  JOIN contract_signatures ON contract_signatures.contract_id = contracts.id
  WHERE contracts.last_reading_id = $1
    AND contracts.status = $2
    AND contract_signatures.state = ANY($3::text[])
    AND ($4::text[] IS NULL OR contracts.city_code = ANY($4::text[]))
  GROUP BY contracts.city_name, contracts.development
  ORDER BY contracts.city_name, contracts.development;
`;

const collator = new Intl.Collator("pt-BR", {
  sensitivity: "base",
  numeric: true,
});

// signature and integration are filters of the approved, and work together. Choosing one by integration
// opens on every signature: what matters then is who is not in the ERP.
async function listLatest({
  user,
  city = null,
  development = null,
  status = DEFAULT_STATUS,
  signature: signatureFilter = null,
  integration: integrationFilter = null,
} = {}) {
  const selectedStatus = contractStatus.list.find(
    (candidate) => candidate.id === status && !candidate.outOfTotals,
  );

  if (!selectedStatus) {
    throw new ValidationError({
      message: `Status desconhecido: use ${listIds(contractStatus.list.filter((candidate) => !candidate.outOfTotals))}.`,
    });
  }

  const selectedIntegration = INTEGRATED_STATUSES.has(selectedStatus.id)
    ? integrationStatus.findFilter(
        integrationFilter ?? integrationStatus.defaultFilter,
      )
    : null;

  if (INTEGRATED_STATUSES.has(selectedStatus.id) && !selectedIntegration) {
    throw new ValidationError({
      message: `Filtro de integração desconhecido: use ${listIds(integrationStatus.filters)}.`,
    });
  }

  const byIntegration =
    selectedIntegration !== null &&
    selectedIntegration.id !== integrationStatus.defaultFilter;
  const withSignatures = SIGNED_STATUSES.has(selectedStatus.id);
  const selectedFilter = withSignatures
    ? signatureStatus.findFilter(
        signatureFilter ??
          (selectedStatus.id === DEFAULT_STATUS && !byIntegration
            ? signatureStatus.defaultFilter
            : ALL_SIGNATURES),
      )
    : null;

  if (withSignatures && !selectedFilter) {
    throw new ValidationError({
      message: `Filtro de assinatura desconhecido: use ${listIds(signatureStatus.filters)}.`,
    });
  }

  const [{ reading, contracts }, sweeps] = await Promise.all([
    findLatest(user),
    signature.findLatest(),
  ]);
  const place = narrow(contracts, { city, development });
  const scope = place.contracts;
  const inStatus = scope.filter(
    (contract) => contract.status === selectedStatus.id,
  );
  const inIntegration = byIntegration
    ? inStatus.filter((contract) =>
        selectedIntegration.states.includes(contract.integration.state),
      )
    : inStatus;
  const shown = selectedFilter
    ? inIntegration.filter((contract) =>
        selectedFilter.states.includes(contract.signature.state),
      )
    : inIntegration;

  // Of the city chosen, or of every city the user sees
  const inView = (item) =>
    place.city
      ? item.name === place.city
      : authorization.canSeeCity(user, item.code);
  const queueState =
    selectedStatus.inQueue && reading
      ? await reviewQueue.findState(
          readingPosition.positionOf(reading, inView),
          user,
        )
      : null;

  // The chat counters of the user's cities
  const shownReading =
    reading && authorization.filterOutput(user, "read:reading", reading);

  return {
    latestReading: shownReading && {
      id: shownReading.id,
      finished_at: shownReading.finished_at.toISOString(),
      // When the contracts shown were read: of the city chosen, or the oldest time of the user's cities
      position_at: readingPosition.positionOf(reading, inView),
      chat_total: shownReading.chat_total,
      chat_read: shownReading.chat_read,
      chat_failed: shownReading.chat_failed,
      chat_finished_at: shownReading.chat_finished_at?.toISOString() ?? null,
      chat_error: shownReading.chat_error,
    },
    latestSweep:
      sweeps.latest &&
      authorization.filterOutput(user, "read:signature_sweep", sweeps.latest),
    latestDoneSweep:
      sweeps.latestDone &&
      authorization.filterOutput(
        user,
        "read:signature_sweep",
        sweeps.latestDone,
      ),
    cities: place.cities,
    city: place.city,
    developments: place.developments,
    development: place.development,
    status: selectedStatus.id,
    signature: selectedFilter?.id ?? null,
    integration: selectedIntegration?.id ?? null,
    status_counts: countBy(scope, (contract) => contract.status),
    // Of the contracts of the integration chosen
    signature_counts: selectedFilter
      ? countFilters(
          signatureStatus.filters,
          inIntegration,
          (contract) => contract.signature.state,
        )
      : null,
    // Of every contract in the status, whatever its signatures
    integration_counts: selectedIntegration
      ? countFilters(
          integrationStatus.filters,
          inStatus,
          (contract) => contract.integration.state,
        )
      : null,
    // When the queue shown was read, on its own or with the reading, and the refresh on its way
    review_queue: queueState && {
      position_at: readingPosition.positionOf(
        reading,
        inView,
        queueState.readAt,
      ),
      active:
        queueState.active &&
        authorization.filterOutput(
          user,
          "read:review_queue_refresh",
          queueState.active,
        ),
    },
    contracts: selectedStatus.inQueue
      ? shown.map(withWait).sort(byWait)
      : shown.sort(byUnit),
  };
}

// The latest finished reading and its contracts in the cities the user sees: { reading, contracts }, with
// reading null before the first one. The attendant of each contract only to who may see the attendants
// ("Vê atendentes"): for anyone else the field is not there at all, so neither the screens, the reports,
// the API nor the search box have it.
async function findLatest(user) {
  const reading = await findLatestReading();
  const seesReviewers = authorization.canSeeReviewers(user);
  const contracts = reading
    ? (
        await database.query({
          text: LATEST_CONTRACTS,
          values: [reading.id, authorization.visibleCities(user)],
        })
      ).rows.map((row) => toContract(row, { seesReviewers }))
    : [];

  return { reading, contracts };
}

// The contracts of one city and development, with the chips to choose them: { cities, city,
// developments, development, contracts }. A city or development the contracts do not have falls back
// to all of them, and choosing a city leaves only its developments.
function narrow(contracts, { city = null, development = null } = {}) {
  const cities = summarizeCities(contracts);
  const chosenCity = cities.some(({ name }) => name === city) ? city : null;
  const inCity = chosenCity
    ? contracts.filter((contract) => contract.city === chosenCity)
    : contracts;
  const developments = summarizeDevelopments(inCity);
  const chosen = developments.some(({ name }) => name === development)
    ? development
    : null;

  return {
    cities,
    city: chosenCity,
    developments,
    development: chosen,
    contracts: chosen
      ? inCity.filter((contract) => contract.development === chosen)
      : inCity,
  };
}

// Approved contracts lacking the broker's or the buyer's signature, per city and development, of the
// cities the user sees, for the home page: { city, development, count }. Empty until a sweep looked at
// the signatures.
async function countPendingSignatures(readingId, user) {
  const result = await database.query({
    text: PENDING_SIGNATURES,
    values: [
      readingId,
      DEFAULT_STATUS,
      signatureStatus.findFilter(signatureStatus.defaultFilter).states,
      authorization.visibleCities(user),
    ],
  });

  return result.rows;
}

// "QD 032 LT 008" as { block: "032", lot: "008" }; both null for a unit out of the pattern
function unitOf(identifier) {
  const unit = UNIT.exec(identifier);
  return { block: unit?.[1] ?? null, lot: unit?.[2] ?? null };
}

function toContract(row, { seesReviewers }) {
  const withSignatures = SIGNED_STATUSES.has(row.status);
  const withIntegration = INTEGRATED_STATUSES.has(row.status);

  return {
    source_code: Number(row.source_code),
    // Null in the contracts saved before the readings knew the cities
    city: row.city_name,
    development: row.development,
    identifier: row.identifier,
    ...unitOf(row.identifier),
    broker: row.broker,
    // returned_from: who had a contract that came back to the queue
    ...(seesReviewers && {
      reviewer: row.reviewer,
      returned_from: row.returned_from,
    }),
    status: row.status,
    sent_at: row.sent_at.toISOString(),
    // Set when the row came from the refresh button after the reading
    refreshed_at: row.refreshed_at?.toISOString() ?? null,
    signature: withSignatures
      ? {
          state: row.signature_state ?? "unchecked",
          error: row.signature_error,
          checked_at: row.signature_checked_at?.toISOString() ?? null,
        }
      : null,
    // Null in an approved contract too when the source system does not say it
    approved_at: withIntegration
      ? (row.status_since?.toISOString() ?? null)
      : null,
    integration: withIntegration
      ? {
          state: integrationStatus.stateOf({
            state: row.integration_state,
            checkedAt: row.integration_checked_at,
            approvedAt: row.status_since,
          }),
          checked_at: row.integration_checked_at?.toISOString() ?? null,
        }
      : null,
    // Items null: the chat was never read
    pendency: pendency.statuses.includes(row.status)
      ? {
          items: row.pendency_items,
          automatic: row.pendency_automatic,
          last_message: row.pendency_last_message,
          read_at: row.pendency_read_at?.toISOString() ?? null,
          error: row.pendency_error,
          checked_at: row.pendency_checked_at?.toISOString() ?? null,
        }
      : null,
  };
}

function summarizeCities(contracts) {
  const cities = new Map();

  for (const contract of contracts.filter(({ city }) => city !== null)) {
    const city = cities.get(contract.city) ?? { name: contract.city, total: 0 };
    city.total++;
    cities.set(contract.city, city);
  }

  return [...cities.values()].sort((first, second) =>
    collator.compare(first.name, second.name),
  );
}

// A development's name may repeat in another city: it is one chip, with the contracts of both
function summarizeDevelopments(contracts) {
  const developments = new Map();

  for (const contract of contracts) {
    const development = developments.get(contract.development) ?? {
      name: contract.development,
      total: 0,
    };
    development.total++;
    developments.set(contract.development, development);
  }

  return [...developments.values()].sort((first, second) =>
    collator.compare(first.name, second.name),
  );
}

// How many contracts each filter shows, by its id
function countFilters(filters, contracts, stateOf) {
  return Object.fromEntries(
    filters.map(({ id, states }) => [
      id,
      contracts.filter((contract) => states.includes(stateOf(contract))).length,
    ]),
  );
}

function countBy(items, keyOf) {
  const counts = {};

  for (const item of items) {
    const key = keyOf(item);
    counts[key] = (counts[key] ?? 0) + 1;
  }

  return counts;
}

// How many days ago the contract was sent for review
function withWait(contract) {
  return {
    ...contract,
    waiting_days: Math.max(
      0,
      calendar.daysBetween(
        calendar.dayOf(contract.sent_at),
        calendar.dayOf(new Date()),
      ),
    ),
  };
}

// By city and development, as every list, and in each one the contract sent first
function byWait(first, second) {
  return (
    collator.compare(first.city ?? "", second.city ?? "") ||
    collator.compare(first.development, second.development) ||
    Date.parse(first.sent_at) - Date.parse(second.sent_at) ||
    byUnit(first, second)
  );
}

// By city and development, then block and lot as numbers ("QD 9" before "QD 10"); units out of the
// pattern last
function byUnit(first, second) {
  return (
    collator.compare(first.city ?? "", second.city ?? "") ||
    collator.compare(first.development, second.development) ||
    Number(first.block === null) - Number(second.block === null) ||
    collator.compare(first.block ?? "", second.block ?? "") ||
    collator.compare(first.lot ?? "", second.lot ?? "") ||
    collator.compare(first.identifier, second.identifier)
  );
}

function listIds(items) {
  return items.map(({ id }) => `"${id}"`).join(", ");
}

async function findLatestReading() {
  const result = await database.query(
    `
      SELECT id, finished_at, cities, chat_total, chat_read, chat_failed, chat_finished_at, chat_error
      FROM readings WHERE status = 'done' ORDER BY finished_at DESC LIMIT 1;
    `,
  );

  return result.rows[0] ?? null;
}

const contract = {
  listLatest,
  findLatest,
  narrow,
  unitOf,
  byUnit,
  countPendingSignatures,
};

export default contract;
