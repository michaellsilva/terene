import { formatInteger } from "#components/format.js";

// Where a refresh of the review queue is, for the page and the "Distribuir" window: ": Cidade Alfa, 1 de
// 6" while it reads one of several cities, or nothing
export function placeOf(refresh) {
  const cities = refresh?.cities ?? [];
  const reading = cities.findIndex((city) => city.status === "reading");

  return cities.length > 1 && reading !== -1
    ? `: ${cities[reading].name ?? "cidade"}, ${formatInteger(reading + 1)} de ${formatInteger(cities.length)}`
    : "";
}
