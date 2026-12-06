// The reviews happen in Brasília, so the screens show its time
const DISPLAY_TIME_ZONE = "America/Sao_Paulo";

const integerFormat = new Intl.NumberFormat("pt-BR");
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

// "05/12 às 16h00"
export function formatMoment(iso) {
  const parts = Object.fromEntries(
    momentFormat
      .formatToParts(new Date(iso))
      .map(({ type, value }) => [type, value]),
  );

  return `${parts.day}/${parts.month} às ${parts.hour}h${parts.minute}`;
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
