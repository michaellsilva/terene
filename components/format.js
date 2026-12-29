// The reviews happen in Brasília, so the screens show its time
const DISPLAY_TIME_ZONE = "America/Sao_Paulo";

const integerFormat = new Intl.NumberFormat("pt-BR");
const percentFormat = new Intl.NumberFormat("pt-BR", {
  style: "percent",
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
});
const dollarFormat = new Intl.NumberFormat("pt-BR", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const WEEKDAYS = ["dom", "seg", "ter", "qua", "qui", "sex", "sáb"];
const momentFormat = new Intl.DateTimeFormat("pt-BR", {
  timeZone: DISPLAY_TIME_ZONE,
  day: "2-digit",
  month: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

const dateFormat = new Intl.DateTimeFormat("pt-BR", {
  timeZone: DISPLAY_TIME_ZONE,
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
});

export function formatInteger(value) {
  return integerFormat.format(value);
}

// "US$ 0,55"
export function formatDollars(value) {
  return `US$ ${dollarFormat.format(value)}`;
}

// "05/12 às 16h00"
export function formatMoment(iso) {
  const parts = Object.fromEntries(
    momentFormat
      .formatToParts(new Date(iso))
      .map(({ type, value }) => [type, value]),
  );

  return `${parts.day}/${parts.month} às ${parts.hour}h${parts.minute}`;
}

// "16h00"
export function formatTime(iso) {
  const parts = Object.fromEntries(
    momentFormat
      .formatToParts(new Date(iso))
      .map(({ type, value }) => [type, value]),
  );

  return `${parts.hour}h${parts.minute}`;
}

// "05/12/2026"
export function formatDate(iso) {
  return dateFormat.format(new Date(iso));
}

// "05/12"
export function formatDay(iso) {
  const parts = Object.fromEntries(
    dateFormat
      .formatToParts(new Date(iso))
      .map(({ type, value }) => [type, value]),
  );

  return `${parts.day}/${parts.month}`;
}

// "78,5%", or "–" with nothing to divide
export function formatShare(count, total) {
  return total > 0 ? percentFormat.format(count / total) : "–";
}

// "01/12", from a day as the reports keep it ("2026-12-01")
export function formatDayKey(day) {
  const [, month, date] = day.split("-");
  return `${date}/${month}`;
}

// "seg", from a day as the reports keep it ("2026-12-01")
export function weekdayOf(day) {
  return WEEKDAYS[new Date(`${day}T12:00:00Z`).getUTCDay()];
}

// How long a pendência is open: "hoje", "1 dia", "5 dias"
export function formatAge(days) {
  return days === 0 ? "hoje" : countOf(days, "dia", "dias");
}

// "1 linha", "3 linhas"
export function countOf(count, singular, plural) {
  return `${formatInteger(count)} ${count === 1 ? singular : plural}`;
}

// "A", "A e B", "A, B e C"
export function listNames(names) {
  return names.length === 1
    ? names[0]
    : `${names.slice(0, -1).join(", ")} e ${names.at(-1)}`;
}

// Connectors kept in lower case when a name written in capitals turns into "Nome Sobrenome"
const NAME_PARTICLES = new Set(["da", "das", "de", "do", "dos", "e"]);

// A person's name as the reports show it: "ANA MARIA DA SILVA" turns into "Ana Maria da Silva", roman
// numerals stay ("JOSE SILVA II"), and a name already in mixed case stays as it was written
export function formatName(name) {
  if (!name) {
    return name;
  }

  const clean = name.trim().replace(/\s+/g, " ");

  if (clean !== clean.toLocaleUpperCase("pt-BR")) {
    return clean;
  }

  return clean
    .split(" ")
    .map((word, index) => {
      const lower = word.toLocaleLowerCase("pt-BR");

      if (index > 0 && NAME_PARTICLES.has(lower)) {
        return lower;
      }

      if (index > 0 && /^[IVX]{1,4}$/.test(word)) {
        return word;
      }

      return lower.charAt(0).toLocaleUpperCase("pt-BR") + lower.slice(1);
    })
    .join(" ");
}
