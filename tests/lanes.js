// The lanes of `npm test` (infra/scripts/run-tests.js): the test files run up to three at a time, each
// in a lane of its own, with its own database, web server, fake source system and email server, so a
// file never cleans another one's data. Lane 1 is .env.test as it is, the lane of a single file, of
// `npm run test:e2e` and of the files that stop the database; lane n gives the database a suffix and
// moves every port up by n - 1. Each Jest worker is the lane of its number (tests/lane-env.js).

// As many as infra/compose.yaml has email servers: email, email-lane-2 and email-lane-3
export const MAX_LANES = 3;

// The settings lane n changes in .env.test
export function laneEnv(lane, env = process.env) {
  if (lane <= 1) {
    return {};
  }

  const shift = lane - 1;
  const database = new URL(env.DATABASE_URL);
  database.pathname = `${database.pathname}_${lane}`;

  return {
    POSTGRES_DB: `${env.POSTGRES_DB}_${lane}`,
    DATABASE_URL: database.href,
    APP_ORIGIN: shifted(env.APP_ORIGIN, shift),
    SOURCE_URL: shifted(env.SOURCE_URL, shift),
    EMAIL_SMTP_PORT: String(Number(env.EMAIL_SMTP_PORT) + shift),
    EMAIL_API_URL: shifted(env.EMAIL_API_URL, shift),
    // `next dev` keeps a lock in its build folder: one folder per lane, so three run side by side
    NEXT_DIST_DIR: `.next/lane-${lane}`,
  };
}

// "http://localhost:3000" → "http://localhost:3001"
function shifted(address, shift) {
  return address.replace(/:(\d+)/, (_, port) => `:${Number(port) + shift}`);
}
