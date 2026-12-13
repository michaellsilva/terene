import database from "#infra/database.js";
import source from "#infra/source.js";
import reading from "#models/reading.js";

// During a launch the team approves hundreds of contracts a day, and one reading a night is too little.
// So the cities whose launch began in the last LAUNCH_ROUND_DAYS days (SOURCE_LAUNCH_DATES, counted in
// Brasília from the launch day) are read again at each time of the round (LAUNCH_ROUND_CRON, in
// infra/queue.js), and only they: their list, the chats of their contracts with a pendência and, after
// it, their signatures. With the registrations in the profile, the chats and the signatures of every
// contract on its way too, and then the review bot's opinions. The other cities keep the contracts of
// the reading before. LAUNCH_ROUND_CITIES ("10,20", optional) leaves only those of the cities in their
// launch.
const DEFAULT_DAYS = 8;
const TIME_ZONE = "America/Sao_Paulo";
const DAY_MS = 24 * 60 * 60 * 1_000;

function days() {
  const value = Number(process.env.LAUNCH_ROUND_DAYS);

  return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_DAYS;
}

// The day of the calendar in Brasília, "2026-12-15"
function dayIn(moment) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(moment);
}

function addDays(day, count) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + count * DAY_MS)
    .toISOString()
    .slice(0, 10);
}

function chosenCities() {
  const codes = (process.env.LAUNCH_ROUND_CITIES ?? "")
    .split(",")
    .map((code) => code.trim())
    .filter(Boolean);

  return codes.length > 0 ? new Set(codes) : null;
}

// The codes of the cities in their launch on the day of the moment given
function citiesOn(moment = new Date()) {
  const today = dayIn(moment);
  const length = days();
  const chosen = chosenCities();

  return source
    .configuredCities()
    .filter(
      ({ code, launchDate }) =>
        launchDate !== null &&
        launchDate <= today &&
        today < addDays(launchDate, length) &&
        (chosen === null || chosen.has(code)),
    )
    .map(({ code }) => code);
}

// Run by the worker at each time of the round. It does not pile up: with no city in its launch, or with
// a reading or a signature sweep still on its way, this time is skipped.
async function start(moment = new Date()) {
  const cities = citiesOn(moment);

  if (cities.length === 0) {
    return { skipped: "no_launch", cities };
  }

  const busy = await database.query(`
    SELECT
      EXISTS (
        SELECT 1 FROM readings
        WHERE status IN ('queued', 'running')
          OR (status = 'done' AND chat_total IS NOT NULL AND chat_finished_at IS NULL)
      )
      OR EXISTS (SELECT 1 FROM signature_sweeps WHERE status IN ('queued', 'running'))
      AS busy;
  `);

  if (busy.rows[0].busy) {
    return { skipped: "busy", cities };
  }

  const created = await reading.request({
    onlyCities: cities,
    sweepAfter: true,
  });

  return { reading: created, cities };
}

const launchRound = {
  citiesOn,
  start,
};

export default launchRound;
