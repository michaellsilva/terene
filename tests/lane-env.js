import { laneEnv } from "#tests/lanes.js";

// Before each test file, in the process Vitest starts for it: the settings of the lane of its worker
// (tests/lanes.js), so the file and every process it starts talk to the database, web server, fake
// source system and email server of its lane
Object.assign(process.env, laneEnv(Number(process.env.VITEST_POOL_ID ?? 1)));
