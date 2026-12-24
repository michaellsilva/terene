import database from "#infra/database.js";

// The daily limits of the costly requests to the source system: the detail of a signature request,
// which asks the signing service on the spot, and the registration of a client (search, registration
// and list of attachments). The worker hands take to the connector (infra/source.js), which refuses a
// request past the day's limit; the count is kept in the database, so a worker started again goes on
// from it. The day is Brasília's. SIGNATURE_DETAIL_DAILY_LIMIT and REGISTRATION_DAILY_LIMIT change the
// limits; an empty value takes the limit away.
//
// The rounds (signature sweeps, audit runs) stop at their share of a day's limit: the rest is kept for
// one contract at a time, the menu, the row's refresh and the review bot. The registrations the daytime
// audit reads (models/audit.js) are counted apart, with a limit of their own that is all theirs
// (DAYTIME_REGISTRATION_DAILY_LIMIT): they never take the room of the night, the menu or the bot.
const TIME_ZONE = "America/Sao_Paulo";
const TODAY = `(now() AT TIME ZONE '${TIME_ZONE}')::date`;
const KINDS = {
  signature_detail: {
    setting: "SIGNATURE_DETAIL_DAILY_LIMIT",
    standard: 300,
    roundShare: 0.8,
  },
  registration: {
    setting: "REGISTRATION_DAILY_LIMIT",
    standard: 400,
    roundShare: 0.8,
  },
  daytime_registration: {
    setting: "DAYTIME_REGISTRATION_DAILY_LIMIT",
    standard: 200,
    roundShare: 1,
  },
  // Not a request: how many contracts the review bot takes in a day (models/bot-attendance.js)
  bot_contract: {
    setting: "BOT_DAILY_LIMIT",
    standard: 5,
    roundShare: 1,
  },
};

const TAKE = `
  INSERT INTO source_usage (day, kind, count, daily_limit)
  VALUES (${TODAY}, $1, 1, $2)
  ON CONFLICT (day, kind) DO UPDATE SET
    count = source_usage.count + 1,
    daily_limit = EXCLUDED.daily_limit
  WHERE source_usage.count < EXCLUDED.daily_limit
  RETURNING count;
`;

// The limit of a kind of request, or null for a kind without one
function limitOf(kind) {
  const settings = KINDS[kind];

  if (!settings) {
    return null;
  }

  const setting = process.env[settings.setting];

  if (setting === undefined) {
    return settings.standard;
  }

  if (setting.trim() === "") {
    return null;
  }

  const value = Number(setting);
  return Number.isInteger(value) && value >= 0 ? value : settings.standard;
}

// For the connector, before each request: counts it and says whether it may go. Two workers, or two jobs
// of the same worker, never get past the limit together: the count goes up in one statement.
async function take(kind) {
  const limit = limitOf(kind);

  if (limit === null) {
    return true;
  }

  if (limit === 0) {
    return false;
  }

  const result = await database.query({ text: TAKE, values: [kind, limit] });
  return result.rowCount === 1;
}

// How much of a day's limit the rounds may use
function roundsOf(kind, limit) {
  return Math.floor(limit * KINDS[kind].roundShare);
}

// For a round, before each contract: whether it may still go on, with its share of the day's limit
async function allowsRound(kind) {
  const limit = limitOf(kind);

  if (limit === null) {
    return true;
  }

  const result = await database.query({
    text: `SELECT count FROM source_usage WHERE day = ${TODAY} AND kind = $1;`,
    values: [kind],
  });
  const used = result.rows[0]?.count ?? 0;

  return used < roundsOf(kind, limit);
}

// For the status page: how much of each limit went today, with the limit the worker had when it last
// counted one, and the share of the rounds. A kind the worker never counted is left out.
async function today() {
  const { rows } = await database.query(`
    SELECT DISTINCT ON (kind) kind, day = ${TODAY} AS today, count, daily_limit
    FROM source_usage
    ORDER BY kind, day DESC;
  `);

  return Object.keys(KINDS).flatMap((kind) => {
    const row = rows.find((found) => found.kind === kind);

    return row
      ? [
          {
            kind,
            used: row.today ? row.count : 0,
            limit: row.daily_limit,
            rounds: roundsOf(kind, row.daily_limit),
          },
        ]
      : [];
  });
}

const sourceLimit = {
  take,
  allowsRound,
  today,
};

export default sourceLimit;
