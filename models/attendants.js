import database from "#infra/database.js";
import { NotFoundError, ValidationError } from "#infra/errors.js";
import authorization from "#models/authorization.js";

// Who may receive a contract awaiting review, by city: the list the source gives for a contract of the
// city, read by the worker when a menu opens on one (models/contract-refresh.js), when a distribution is
// about to be made (models/review-queue.js) and again before a "Direcionar atendimento"
// (models/contract-action.js). Only the code, the name and whether the person was online; each read
// replaces the city's list. For handing out the contracts of a city (models/distribution.js), also
// whether a distribution may give the person contracts (false for the ones the worker's settings leave
// out) and, with the limits in the profile, how many contracts each one may have in review at once and
// the review teams they are in.
// Apart from the lists, the people an administrator marked as not reviewing: no distribution gives them
// a contract, in any city, until they are marked back.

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
// once (null: none known), their teams, whether a distribution may give them contracts and whether they
// are reviewing, as an administrator marked.
async function ofCity(cityCode, { limits = false } = {}) {
  return (await ofCities([cityCode], { limits })).get(cityCode) ?? null;
}

// The lists of several cities, by the city's code; a city whose list was never read is not there
async function ofCities(cityCodes, { limits = false } = {}) {
  const { rows } = await database.query({
    text: `
      SELECT city_code, code, name, online, review_limit, teams, distributable, read_at,
        NOT EXISTS (
          SELECT 1 FROM attendants_not_reviewing
          WHERE attendants_not_reviewing.code = source_attendants.code
        ) AS reviewing
      FROM source_attendants
      WHERE city_code = ANY($1::text[])
      ORDER BY online DESC, name, code;
    `,
    values: [cityCodes],
  });
  const lists = new Map();

  for (const row of rows) {
    const list = lists.get(row.city_code) ?? { read_at: null, people: [] };
    const readAt = row.read_at.toISOString();

    if (list.read_at === null || readAt > list.read_at) {
      list.read_at = readAt;
    }

    list.people.push({
      code: Number(row.code),
      name: row.name,
      online: row.online,
      ...(limits && {
        limit: row.review_limit,
        teams: row.teams,
        distributable: row.distributable,
        reviewing: row.reviewing,
      }),
    });
    lists.set(row.city_code, list);
  }

  return lists;
}

// Marks a person of the lists as not reviewing, or as reviewing again ({ reviewing }), by their code in
// the source system. Only of the cities the user sees.
async function update(code, input, user) {
  const personCode = Number(code);
  const { rows } = await database.query({
    text: `
      SELECT name FROM source_attendants
      WHERE code = $1 AND ($2::text[] IS NULL OR city_code = ANY($2::text[]))
      ORDER BY read_at DESC
      LIMIT 1;
    `,
    values: [
      Number.isSafeInteger(personCode) ? personCode : 0,
      authorization.visibleCities(user),
    ],
  });

  if (rows.length === 0) {
    throw new NotFoundError({
      message: "Assistente não encontrado.",
      action:
        "Confira o código: a pessoa precisa estar na lista de quem pode receber os contratos.",
    });
  }

  if (typeof input?.reviewing !== "boolean") {
    throw new ValidationError({
      message: "Diga em reviewing se a pessoa está conferindo.",
      action: 'Envie { "reviewing": false } ou { "reviewing": true }.',
    });
  }

  const [{ name }] = rows;

  if (input.reviewing) {
    await database.query({
      text: "DELETE FROM attendants_not_reviewing WHERE code = $1;",
      values: [personCode],
    });
  } else {
    await database.query({
      text: `
        INSERT INTO attendants_not_reviewing (code, name, marked_by) VALUES ($1, $2, $3)
        ON CONFLICT (code) DO NOTHING;
      `,
      values: [personCode, name, user.id],
    });
  }

  return { code: personCode, name, reviewing: input.reviewing };
}

const attendants = {
  save,
  saveLimits,
  ofCity,
  ofCities,
  update,
};

export default attendants;
