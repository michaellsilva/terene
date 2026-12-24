// The longer a contract has been still, the less likely a night brings something new about it, and
// reading every one of them every night costs the external system hundreds of requests for nothing. So
// the nightly round looks every night only at what moved lately, and at the rest every so many nights,
// each contract on its own night, so that every round weighs about the same. Something new about a
// contract (its status, a message, a signature) brings it back to every night.
const DAY_MS = 24 * 60 * 60 * 1000;
// Still for less than so many days: so many nights between two looks. Past the last step, the longest.
const STEPS = [
  { days: 3, nights: 1 },
  { days: 14, nights: 2 },
  { days: 21, nights: 3 },
];
const DEFAULT_LONGEST = 7;
// The rounds start at the same time, but a contract's place in each one varies
const SLACK_MS = 2 * 60 * 60 * 1000;

// The most nights between two looks at the same contract. STILL_CONTRACT_NIGHTS changes it, and 1 looks
// at everything every night.
function longest() {
  const value = Number(process.env.STILL_CONTRACT_NIGHTS);
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_LONGEST;
}

// How many nights apart the round looks at something still since then
function nightsApart(since, at) {
  const days = (at.getTime() - since.getTime()) / DAY_MS;
  const nights = STEPS.find((step) => days < step.days)?.nights ?? longest();

  return Math.min(nights, longest());
}

// Whether what was seen then still counts: no more nights went by than the ones between two looks. Past
// that, a night was missed.
function stands(seenAt, nights, at) {
  return (
    seenAt !== null &&
    at.getTime() - seenAt.getTime() <= nights * DAY_MS + SLACK_MS
  );
}

// Whether the round of this moment looks at the contract again: it is its night, or it missed one
function isDue({ sourceCode, seenAt, nights, at }) {
  const night = Math.floor(at.getTime() / DAY_MS);

  return (
    !stands(seenAt, nights, at) || (night + Number(sourceCode)) % nights === 0
  );
}

// The latest of some moments, the nulls left out
function latest(...moments) {
  return new Date(
    Math.max(...moments.filter(Boolean).map((moment) => moment.getTime())),
  );
}

// SQL: when the contract last went from one status to another, as the app saw it or as the external
// system tells, or null. until: an SQL moment, to leave out what came after it.
function movedAt({ until = "now()", from = null } = {}) {
  const changes = `
    SELECT max(seen_at) FROM contract_status_changes
    WHERE contract_status_changes.contract_id = contracts.id AND seen_at <= ${until}`;

  return from
    ? `(${changes} AND previous_status = ANY(${from}))`
    : `GREATEST(
        (${changes} AND previous_status IS NOT NULL),
        CASE WHEN contracts.status_since <= ${until} THEN contracts.status_since END
      )`;
}

const stillness = {
  longest,
  nightsApart,
  stands,
  isDue,
  latest,
  movedAt,
};

export default stillness;
