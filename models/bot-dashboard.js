import database from "#infra/database.js";
import authorization from "#models/authorization.js";
import contract from "#models/contract.js";
import reviewRules from "#models/review-rules.js";
import review from "#models/review.js";

// The "Painel" tab of the review bot's page: what to do now with the contracts on their way, by the
// bot's opinion of each, and how the bot is doing. Everything comes from what the app already keeps:
// nothing is read from the source system here.
//
// Each list of contracts shows this many, the ones sent first at the top
const LIST_SIZE = 5;
// The brokers and the missing items with more contracts, and how many of each the page shows
const TOP_SIZE = 8;
// What each broker's contracts lack the most, in the broker's line
const LACKS_PER_BROKER = 2;
// The days of "Contratos conferidos por dia", today included
const DAYS = 7;
const TIME_ZONE = "America/Sao_Paulo";

const collator = new Intl.Collator("pt-BR");

// What the bot checked in each of the last days: sent to it (the contracts of the user's cities) and in
// the audit runs, which count city by city. $1 is the cities, or null for all of them.
const CHECKED_BY_DAY = `
  WITH days AS (
    SELECT generate_series(today - ${DAYS - 1}, today, interval '1 day')::date AS day
    FROM (SELECT (now() AT TIME ZONE '${TIME_ZONE}')::date AS today) AS clock
  ), checked AS (
    SELECT (bot_reviews.finished_at AT TIME ZONE '${TIME_ZONE}')::date AS day, 1 AS count
    FROM bot_reviews
    JOIN contracts ON contracts.id = bot_reviews.contract_id
    WHERE bot_reviews.status = 'done'
      AND bot_reviews.finished_at >= now() - interval '${DAYS} days'
      AND ($1::text[] IS NULL OR contracts.city_code = ANY($1::text[]))
    UNION ALL
    SELECT
      (audit_runs.started_at AT TIME ZONE '${TIME_ZONE}')::date,
      COALESCE((city->>'audited_count')::int, 0)
    FROM audit_runs, jsonb_array_elements(COALESCE(audit_runs.cities, '[]'::jsonb)) AS city
    WHERE audit_runs.started_at >= now() - interval '${DAYS} days'
      AND ($1::text[] IS NULL OR city->>'code' = ANY($1::text[]))
  )
  SELECT to_char(days.day, 'YYYY-MM-DD') AS day, COALESCE(sum(checked.count), 0)::int AS count
  FROM days
  LEFT JOIN checked USING (day)
  GROUP BY days.day
  ORDER BY days.day;
`;

// The answers people gave of the bot's opinions ("Concordo", "Discordo"), of the contracts of the place
// chosen. $1 is the cities the user sees, $2 the city and $3 the development chosen, each null for all.
const ANSWERS = `
  SELECT count(*)::int AS total, count(*) FILTER (WHERE review_feedback.agrees)::int AS agreed
  FROM review_feedback
  JOIN contract_reviews ON contract_reviews.id = review_feedback.review_id
  JOIN contracts ON contracts.id = contract_reviews.contract_id
  WHERE ($1::text[] IS NULL OR contracts.city_code = ANY($1::text[]))
    AND ($2::text IS NULL OR contracts.city_name = $2)
    AND ($3::text IS NULL OR contracts.development = $3);
`;

// The contracts on their way of one city and development, or of all the cities the user sees. opinions
// is the promise of review.listLatest with every verdict, when the page already asked for it.
async function summarize({
  user,
  city = null,
  development = null,
  opinions = null,
}) {
  const cities = authorization.visibleCities(user);
  const [list, days] = await Promise.all([
    opinions ??
      review.listLatest({
        user,
        city,
        development,
        verdict: reviewRules.allVerdicts,
      }),
    database.query({ text: CHECKED_BY_DAY, values: [cities] }),
  ]);
  // A place that is not among the contracts was left out by the list
  const answers = await database.query({
    text: ANSWERS,
    values: [cities, list.city, list.development],
  });
  const of = (verdict) =>
    list.contracts.filter((item) => item.verdict === verdict);
  const pendency = of("pendency");
  const unknown = of("unknown").sort(bySending);
  const approve = list.shadow?.verdicts.find(
    ({ verdict }) => verdict === "approve",
  );

  return {
    latestReading: list.latestReading,
    cities: list.cities,
    city: list.city,
    developments: list.developments,
    development: list.development,
    total: list.contracts.length,
    approve: firstOf(of("approve")),
    recheck: firstOf(of("recheck")),
    signature: firstOf(of("signature")),
    pendency: {
      total: pendency.length,
      ...countByBroker(pendency),
      lacks: tally(pendency, reviewRules.lackOf).slice(0, TOP_SIZE),
    },
    unknown: {
      total: unknown.length,
      reasons: tally(unknown, reviewRules.describe).slice(0, LIST_SIZE),
      // To send them to the bot
      source_codes: unknown.map((item) => item.source_code),
    },
    places: countByPlace(list.contracts),
    // The contracts the bot said could be approved and that the reviewers decided since: how many, and
    // in how many of them they asked for something afterwards
    approve_outcome: {
      decided: approve?.decided ?? 0,
      wrong: approve?.turned_pendency ?? 0,
    },
    answers: answers.rows[0],
    days: days.rows,
  };
}

// How many contracts there are and the ones sent first, each with the reasons that decided its opinion
function firstOf(contracts) {
  return {
    total: contracts.length,
    contracts: contracts
      .sort(bySending)
      .slice(0, LIST_SIZE)
      .map((item) => ({
        source_code: item.source_code,
        development: item.development,
        identifier: item.identifier,
        block: item.block,
        lot: item.lot,
        broker: item.broker,
        reviewer: item.reviewer,
        sent_at: item.sent_at,
        reasons: reviewRules.decisive(item),
      })),
  };
}

// The brokers with more contracts to fix and what these lack the most: { broker_count, brokers:
// [{ name, total, lacks }] }. A contract without a broker goes under null.
function countByBroker(contracts) {
  const brokers = [...Map.groupBy(contracts, ({ broker }) => broker)]
    .map(([name, items]) => ({
      name,
      total: items.length,
      lacks: tally(items, reviewRules.lackOf)
        .slice(0, LACKS_PER_BROKER)
        .map(({ label }) => label),
    }))
    .sort(
      (first, second) =>
        second.total - first.total ||
        collator.compare(first.name ?? "", second.name ?? ""),
    );

  return { broker_count: brokers.length, brokers: brokers.slice(0, TOP_SIZE) };
}

// Each development's contracts by opinion, the ones with more contracts first
function countByPlace(contracts) {
  return [
    ...Map.groupBy(contracts, (item) =>
      JSON.stringify([item.city, item.development]),
    ),
  ]
    .map(([key, items]) => {
      const [city, development] = JSON.parse(key);

      return {
        city,
        development,
        total: items.length,
        verdicts: Object.fromEntries(
          reviewRules.verdicts.map(({ id }) => [
            id,
            items.filter(({ verdict }) => verdict === id).length,
          ]),
        ),
      };
    })
    .sort(
      (first, second) =>
        second.total - first.total ||
        collator.compare(first.development, second.development),
    );
}

// How many contracts have each of the reasons that decided their opinion, by the name nameOf gives them:
// { label, count }, the most common first. A contract counts once for each name.
function tally(contracts, nameOf) {
  const counts = new Map();

  for (const item of contracts) {
    for (const label of new Set(reviewRules.decisive(item).map(nameOf))) {
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
  }

  return [...counts]
    .map(([label, count]) => ({ label, count }))
    .sort(
      (first, second) =>
        second.count - first.count ||
        collator.compare(first.label, second.label),
    );
}

function bySending(first, second) {
  return (
    first.sent_at.localeCompare(second.sent_at) ||
    contract.byUnit(first, second)
  );
}

const botDashboard = { summarize };

export default botDashboard;
