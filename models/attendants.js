import database from "#infra/database.js";

// Who may receive a contract awaiting review, by city: the list the source gives for a contract of the
// city, read by the worker when a menu opens on one (models/contract-refresh.js) and again before a
// "Direcionar atendimento" (models/contract-action.js). Only the code, the name and whether the person
// was online; each read replaces the city's list. For handing out the contracts of a city
// (models/distribution.js), also whether a distribution may give the person contracts (false for the
// ones the worker's settings leave out) and, with the limits in the profile, how many contracts each
// one may have in review at once and the review teams they are in.

// Saves the city's list as just read: { code, name, online, distributable }. What was read of the
// limits stays.
async function save(cityCode, people) {
  await database.query({
    text: `
      WITH saved AS (
        INSERT INTO source_attendants (city_code, code, name, online, distributable, read_at)
        SELECT $1, code, name, online, distributable, now()
        FROM unnest($2::bigint[], $3::text[], $4::boolean[], $5::boolean[])
          AS person(code, name, online, distributable)
        ON CONFLICT (city_code, code)
        DO UPDATE SET name = EXCLUDED.name, online = EXCLUDED.online,
          distributable = EXCLUDED.distributable, read_at = EXCLUDED.read_at
        RETURNING code
      )
      DELETE FROM source_attendants
      WHERE city_code = $1 AND NOT (code = ANY($2::bigint[]));
    `,
    values: [
      cityCode,
      people.map(({ code }) => code),
      people.map(({ name }) => name),
      people.map(({ online }) => online),
      people.map(({ distributable = true }) => distributable),
    ],
  });
}

// Saves the limits as just read, for the people of the city's list: { general, people: [{ code, limit,
// teams }] }. Whoever has no limit of their own takes the general one, and whoever is not in a team's
// row has no team.
async function saveLimits(cityCode, { general, people }) {
  await database.query({
    text: `
      UPDATE source_attendants
      SET
        review_limit = COALESCE(
          (
            SELECT (item->>'limit')::integer
            FROM jsonb_array_elements($3::jsonb) AS item
            WHERE (item->>'code')::bigint = source_attendants.code
          ),
          $2::integer
        ),
        teams = COALESCE(
          (
            SELECT ARRAY(SELECT jsonb_array_elements_text(item->'teams'))
            FROM jsonb_array_elements($3::jsonb) AS item
            WHERE (item->>'code')::bigint = source_attendants.code
          ),
          '{}'
        )
      WHERE city_code = $1;
    `,
    values: [cityCode, general, JSON.stringify(people)],
  });
}

// The city's list, online first and then by name, with when it was read; null when it never was.
// With "limits", what a distribution needs of each person too: their limit of contracts in review at
// once (null: none known), their teams and whether a distribution may give them contracts.
async function ofCity(cityCode, { limits = false } = {}) {
  const { rows } = await database.query({
    text: `
      SELECT code, name, online, review_limit, teams, distributable, read_at
      FROM source_attendants
      WHERE city_code = $1
      ORDER BY online DESC, name;
    `,
    values: [cityCode],
  });

  if (rows.length === 0) {
    return null;
  }

  return {
    read_at: rows
      .map((row) => row.read_at)
      .reduce((latest, at) => (at > latest ? at : latest))
      .toISOString(),
    people: rows.map(
      ({ code, name, online, review_limit, teams, distributable }) => ({
        code: Number(code),
        name,
        online,
        ...(limits && { limit: review_limit, teams, distributable }),
      }),
    ),
  };
}

const attendants = {
  save,
  saveLimits,
  ofCity,
};

export default attendants;
