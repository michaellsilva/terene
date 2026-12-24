import database from "#infra/database.js";
import seed from "#tests/seed.js";

// What the tests of the distribution routes start from: Cidade Alfa with four contracts awaiting review,
// sent on four days, three people online who may receive them, one who is offline and one the worker's
// settings leave out of every distribution; Cidade Beta with one contract and one person; Cidade Gama with
// one contract and two people, one of them also of Cidade Alfa.
const OTHER_CITY = { code: "20", name: "Cidade Beta" };
const THIRD_CITY = { code: "30", name: "Cidade Gama" };

const PAULA = { code: 501, name: "Paula Conferente" };
const RAFAEL = { code: 502, name: "Rafael Conferente" };
const ERICA = { code: 503, name: "Erica Conferente" };
const SILVIO = { code: 504, name: "Silvio Conferente" };
const NEIDE = { code: 505, name: "Neide Conferente" };
const BRUNO = { code: 601, name: "Bruno Conferente" };
const CARLA = { code: 701, name: "Carla Conferente" };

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
    cities: [seed.CITY, OTHER_CITY, THIRD_CITY],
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
  // Sent before all but one of the contracts of Cidade Alfa
  await seed.insertContracts(readingId, [awaiting(20, "Residencial Delta")], {
    city: THIRD_CITY,
    sentAt: "2026-12-02T12:00:00Z",
  });

  // Who may receive a contract of each city, with the limits, as a refresh of one read them
  await database.query({
    text: `
      INSERT INTO source_attendants
        (city_code, code, name, online, review_limit, teams, distributable)
      VALUES
        ('10', $1, $2, true, 3, '{Equipe Alfa}', true),
        ('10', $3, $4, true, NULL, '{}', true),
        ('10', $5, $6, true, 2, '{Equipe Alfa,Equipe Geral}', true),
        ('10', $7, $8, false, 4, '{Equipe Alfa}', true),
        ('10', $9, $10, true, 9, '{Equipe Alfa}', false),
        ('20', $11, $12, true, 5, '{}', true),
        ('30', $13, $14, true, 1, '{Equipe Gama}', true),
        ('30', $5, $6, true, 2, '{Equipe Gama}', true);`,
    values: [
      PAULA.code,
      PAULA.name,
      RAFAEL.code,
      RAFAEL.name,
      ERICA.code,
      ERICA.name,
      SILVIO.code,
      SILVIO.name,
      NEIDE.code,
      NEIDE.name,
      BRUNO.code,
      BRUNO.name,
      CARLA.code,
      CARLA.name,
    ],
  });
}

const distributionSeed = {
  OTHER_CITY,
  THIRD_CITY,
  PAULA,
  RAFAEL,
  ERICA,
  SILVIO,
  NEIDE,
  BRUNO,
  CARLA,
  insert,
};

export default distributionSeed;
