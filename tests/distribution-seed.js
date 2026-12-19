import database from "#infra/database.js";
import seed from "#tests/seed.js";

// What the tests of the distribution routes start from: Cidade Alfa with four contracts awaiting review,
// sent on four days, and three people who may receive them; Cidade Beta with one of each.
const OTHER_CITY = { code: "20", name: "Cidade Beta" };

const PAULA = { code: 501, name: "Paula Conferente" };
const RAFAEL = { code: 502, name: "Rafael Conferente" };
const ERICA = { code: 503, name: "Erica Conferente" };
const BRUNO = { code: 601, name: "Bruno Conferente" };

function awaiting(code, development = "Residencial Alfa") {
  return [
    code,
    development,
    `QD 01 LT ${String(code).padStart(2, "0")}`,
    "Ana",
    null,
    "awaiting",
    null,
  ];
}

function withReviewer(code, reviewer, status = "in_review") {
  return [
    code,
    "Residencial Alfa",
    `QD 02 LT ${String(code).padStart(2, "0")}`,
    "Ana",
    reviewer,
    status,
    null,
  ];
}

async function insert() {
  const readingId = await seed.insertDoneReading({
    cities: [seed.CITY, OTHER_CITY],
  });

  // The oldest is not the one with the lowest code
  for (const [row, sentAt] of [
    [awaiting(1), "2026-12-03T13:00:00Z"],
    [awaiting(2), "2026-12-01T13:00:00Z"],
    [awaiting(3), "2026-12-02T13:00:00Z"],
    [awaiting(4, "Residencial Gama"), "2026-12-04T13:00:00Z"],
  ]) {
    await seed.insertContracts(readingId, [row], { sentAt });
  }

  await seed.insertContracts(readingId, [
    // The list of contracts writes the name its own way
    withReviewer(5, "PAULA  CONFERENTE"),
    withReviewer(6, "Paula Conferente"),
    withReviewer(7, "Rafael Conferente"),
    // Only a contract in review counts against the limit
    withReviewer(8, "Érica Conferente", "pending"),
  ]);
  await seed.insertContracts(
    readingId,
    [withReviewer(9, "Paula Conferente"), awaiting(10, "Residencial Beta")],
    { city: OTHER_CITY },
  );

  // Who may receive a contract of each city, with the limits, as a refresh of one read them
  await database.query({
    text: `
      INSERT INTO source_attendants (city_code, code, name, online, review_limit, teams)
      VALUES
        ('10', $1, $2, true, 3, '{Equipe Alfa}'),
        ('10', $3, $4, false, NULL, '{}'),
        ('10', $5, $6, false, 2, '{Equipe Alfa,Equipe Geral}'),
        ('20', $7, $8, true, 5, '{}');`,
    values: [
      PAULA.code,
      PAULA.name,
      RAFAEL.code,
      RAFAEL.name,
      ERICA.code,
      ERICA.name,
      BRUNO.code,
      BRUNO.name,
    ],
  });
}

const distributionSeed = {
  OTHER_CITY,
  PAULA,
  RAFAEL,
  ERICA,
  BRUNO,
  insert,
};

export default distributionSeed;
