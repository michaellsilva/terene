import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";

// `npm test`: the integration tests in lanes (tests/lanes.js). With no file named, three lanes at once,
// each with its own database, email server and `next dev`, and Jest gives each worker a lane; the files
// that stop the database run after them, alone. With a file or folder named, one lane, one file at a
// time. TEST_LANES sets the number of lanes. Other arguments go to Jest.
process.env.NODE_ENV = "test";
await import("#infra/env.js");
const { laneEnv, MAX_LANES } = await import("#tests/lanes.js");

const execFileAsync = promisify(execFile);
const args = process.argv.slice(2);
const flags = args.filter((arg) => arg.startsWith("-"));
const named = args.length > flags.length;
const lanes = Math.min(
  Number(process.env.TEST_LANES) || (named ? 1 : MAX_LANES),
  MAX_LANES,
);
const servers = [];

// Ctrl+C reaches Jest, but not the servers, which have process groups of their own
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, async () => {
    await stopServers();
    process.exit(130);
  });
}

let failed = false;

try {
  if (lanes > 1) {
    await startEmailServers();
  }

  for (let lane = 1; lane <= lanes; lane++) {
    await execFileAsync(
      process.execPath,
      ["infra/scripts/create-database.js"],
      {
        env: envOf(lane),
      },
    );
    servers.push(startServer(lane));
  }

  if (lanes === 1) {
    failed = !(await jest(["--runInBand", ...args]));
  } else {
    const files = await testFiles();
    const alone = await stoppingTheDatabase(files);

    const together = files.filter((file) => !alone.includes(file));

    if (together.length > 0) {
      failed = !(await jest([
        `--maxWorkers=${lanes}`,
        ...flags,
        "--runTestsByPath",
        ...together,
      ]));
    }

    if (alone.length > 0) {
      failed =
        !(await jest([
          "--runInBand",
          ...flags,
          "--runTestsByPath",
          ...alone,
        ])) || failed;
    }
  }
} finally {
  await stopServers();
}

if (failed) {
  for (const server of servers.filter(({ crashed }) => crashed)) {
    console.error(
      `\nnext dev da faixa ${server.lane} parou:\n${server.output}`,
    );
  }
}

process.exit(failed ? 1 : 0);

function envOf(lane) {
  return { ...process.env, ...laneEnv(lane) };
}

// The email servers of lanes 2 and up; the first comes up with `npm run services:up`
async function startEmailServers() {
  const services = Array.from(
    { length: lanes - 1 },
    (_, index) => `email-lane-${index + 2}`,
  );

  await execFileAsync("docker", [
    "compose",
    "--file",
    "infra/compose.yaml",
    "--profile",
    "test-lanes",
    "up",
    "--detach",
    "--wait",
    "--wait-timeout",
    "60",
    ...services,
  ]);
}

// The lane's `next dev`, in a process group of its own to stop with everything it starts. What it
// prints stays aside, shown only if it stops before the tests end and the tests fail.
function startServer(lane) {
  const env = envOf(lane);
  const child = spawn(
    "npx",
    ["next", "dev", "--port", new URL(env.APP_ORIGIN).port],
    {
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const server = { lane, child, output: "", stopping: false, crashed: false };
  const collect = (chunk) => {
    server.output = (server.output + chunk).slice(-20_000);
  };

  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  child.once("exit", () => {
    server.crashed = !server.stopping;
  });

  return server;
}

async function stopServers() {
  await Promise.all(
    servers
      .filter(
        ({ child, stopping }) =>
          !stopping && child.exitCode === null && child.signalCode === null,
      )
      .map(async (server) => {
        const exit = once(server.child, "exit");
        server.stopping = true;
        process.kill(-server.child.pid, "SIGTERM");
        await exit;
      }),
  );
}

// The test files Jest would run, as paths
async function testFiles() {
  const { stdout } = await execFileAsync(
    "npx",
    ["jest", "--listTests", "--json", ...args],
    { maxBuffer: 10_000_000 },
  );

  return JSON.parse(stdout).toSorted();
}

// The files that stop the Postgres container, which every lane shares
async function stoppingTheDatabase(files) {
  const stopping = await Promise.all(
    files.map(async (file) =>
      (await readFile(file, "utf8")).includes("stopDatabase("),
    ),
  );

  return files.filter((_, index) => stopping[index]);
}

// Jest with the given arguments, its output as it comes; true when every test passes
async function jest(jestArgs) {
  const child = spawn("npx", ["jest", "--verbose", ...jestArgs], {
    stdio: "inherit",
  });
  const [code] = await once(child, "exit");

  return code === 0;
}
