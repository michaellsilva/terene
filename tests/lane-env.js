import { laneEnv } from "#tests/lanes.js";

// Before each test file: the settings of the lane of this Jest worker (tests/lanes.js), so the file talks
// to the database, web server, fake source system and email server of its lane
Object.assign(process.env, laneEnv(Number(process.env.JEST_WORKER_ID ?? 1)));
