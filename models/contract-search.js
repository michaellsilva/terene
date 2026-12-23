import signatureStatus from "#models/signature-status.js";

// The search box of the contracts list, like the one of the review screen of the source system: a word
// is found in any column of the row (code, city, development, block and lot, broker, attendant,
// pendência and signature), whatever its capitals and accents, and every word typed must be in the row.
// "QD 74" and "LT 8" find that block and lot exactly, with or without the zeros the list writes
// ("QD 074 LT 008"). No database here, so the page filters while the person types.

// "qd 74", "qd74", "lt 008", "qd 25a": a block or lot starts with a digit, so "ltda" stays a word
const UNIT_TERM = /\b(qd|lt)\s*(\d[a-z0-9]*)\b/g;

function filter(contracts, query) {
  const { units, words } = parse(query);

  if (units.length === 0 && words.length === 0) {
    return contracts;
  }

  return contracts.filter((contract) => {
    const text = searchableText(contract);

    return (
      units.every(
        ({ part, value }) =>
          contract[part] !== null &&
          withoutZeros(normalize(contract[part])) === value,
      ) && words.every((word) => text.includes(word))
    );
  });
}

function isActive(query) {
  return normalize(query) !== "";
}

function parse(query) {
  const units = [];
  const rest = normalize(query).replace(UNIT_TERM, (whole, kind, value) => {
    units.push({
      part: kind === "qd" ? "block" : "lot",
      value: withoutZeros(value),
    });
    return " ";
  });

  return { units, words: rest.split(" ").filter(Boolean) };
}

// What the row shows. The identifier also goes without its zeros, so "74" finds "QD 074".
function searchableText(contract) {
  const items = contract.pendency?.items ?? [];

  return normalize(
    [
      contract.source_code,
      contract.city,
      contract.development,
      contract.identifier,
      contract.identifier?.replace(/\b0+(?=\d)/g, ""),
      contract.broker,
      contract.reviewer,
      contract.returned_from,
      contract.signature &&
        signatureStatus.find(contract.signature.state).label,
      ...items.flatMap((item) => [item.field, item.description, item.text]),
    ]
      .filter(Boolean)
      .join(" | "),
  );
}

function normalize(text) {
  return String(text ?? "")
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function withoutZeros(part) {
  return part.replace(/^0+(?=.)/, "");
}

const contractSearch = {
  filter,
  isActive,
};

export default contractSearch;
