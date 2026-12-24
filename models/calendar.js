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

// Brazil's national holidays on a fixed day, by month and day. The days off a city or a company adds, as
// Carnival and Corpus Christi, are not among them.
const FIXED_HOLIDAYS = {
  "01-01": "Confraternização Universal",
  "04-21": "Tiradentes",
  "05-01": "Dia do Trabalho",
  "09-07": "Independência",
  "10-12": "Nossa Senhora Aparecida",
  "11-02": "Finados",
  "11-15": "Proclamação da República",
  "11-20": "Consciência Negra",
  "12-25": "Natal",
};

// The name of the national holiday of a day, as dayOf gives it, or null
function holidayOf(day) {
  if (daysBetween(day, easterOf(Number(day.slice(0, 4)))) === 2) {
    return "Sexta-feira Santa";
  }

  return FIXED_HOLIDAYS[day.slice(5)] ?? null;
}

// Easter Sunday of a year, "2027-03-28", by the Gregorian calendar's anonymous algorithm
function easterOf(year) {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor((b - Math.floor((b + 8) / 25) + 1) / 3);
  const h = (19 * a + b - Math.floor(b / 4) - d + 15) % 30;
  const l = (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - h - (c % 4)) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const n = h + l - 7 * m + 114;
  const month = String(Math.floor(n / 31)).padStart(2, "0");
  const day = String((n % 31) + 1).padStart(2, "0");

  return `${year}-${month}-${day}`;
}

const calendar = {
  dayOf,
  daysBetween,
  holidayOf,
};

export default calendar;
