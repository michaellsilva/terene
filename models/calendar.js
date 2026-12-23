// The days as the team counts them: a day is a day in Brasília, as on the screens (components/format.js).
// No database: the pages use it too.
const MS_PER_DAY = 86_400_000;
const dayFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Sao_Paulo",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

// "2026-12-01", the day of a moment
function dayOf(instant) {
  return dayFormat.format(new Date(instant));
}

// How many days from one day to the other, both as dayOf gives them
function daysBetween(from, to) {
  return Math.round((Date.parse(to) - Date.parse(from)) / MS_PER_DAY);
}

const calendar = {
  dayOf,
  daysBetween,
};

export default calendar;
