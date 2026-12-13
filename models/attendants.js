import database from "#infra/database.js";

// Who may receive a contract awaiting review, by city: the list the source gives for a contract of the
// city, read by the worker when a menu opens on one (models/contract-refresh.js) and again before a
// "Direcionar atendimento" (models/contract-action.js). Only the code, the name and whether the person
// was online; each read replaces the city's list.

// Saves the city's list as just read: { code, name, online }
async function save(cityCode, people) {
  await database.query({
    text: `
      WITH saved AS (
        INSERT INTO source_attendants (city_code, code, name, online, read_at)
        SELECT $1, code, name, online, now()
        FROM unnest($2::bigint[], $3::text[], $4::boolean[]) AS person(code, name, online)
        ON CONFLICT (city_code, code)
        DO UPDATE SET name = EXCLUDED.name, online = EXCLUDED.online, read_at = EXCLUDED.read_at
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
    ],
  });
}

// The city's list, online first and then by name, with when it was read; null when it never was
async function ofCity(cityCode) {
  const { rows } = await database.query({
    text: `
      SELECT code, name, online, read_at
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
    people: rows.map(({ code, name, online }) => ({
      code: Number(code),
      name,
      online,
    })),
  };
}

const attendants = {
  save,
  ofCity,
};

export default attendants;
