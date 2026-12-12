import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import retry from "async-retry";
import { laneEnv, MAX_LANES } from "#tests/lanes.js";

const execFileAsync = promisify(execFile);

// Once, before the tests: Postgres, an email server per lane, and per lane its database and a `next dev`
// with NODE_ENV=test (tests/lanes.js). Answers once every server answers, and stops them after the tests.
export default async function setup(project) {
  const lanes = Array.from(
    { length: Math.min(project.globalConfig.maxWorkers, MAX_LANES) },
    (_, index) => index + 1,
  );
  const servers = [];
  const envs = lanes.map((lane) => ({ ...process.env, ...laneEnv(lane) }));

  await assertFreePorts(envs);

  // A run stopped halfway, with Ctrl+C, does not leave a server behind
  process.once("exit", () => {
    for (const server of servers) {
      stopGroup(server);
    }
  });

  await compose(
    "up",
    "--detach",
    "--wait",
    "--wait-timeout",
    "60",
    "database",
    "email",
    ...lanes.slice(1).map((lane) => `email-lane-${lane}`),
  );

  for (const [index, env] of envs.entries()) {
    await execFileAsync(
      process.execPath,
      ["infra/scripts/create-database.js"],
      {
        env,
      },
    );
    servers.push(startServer(lanes[index], env));
  }

  await Promise.all(servers.map(waitUntilAnswering));

  return async function teardown() {
    await Promise.all(servers.map(stopServer));

    for (const server of servers.filter(({ crashed }) => crashed)) {
      console.error(
        `\nnext dev da faixa ${server.lane} parou:\n${server.output}`,
      );
    }
  };
}

// A server already on a lane's port, as `npm run dev` or one left by a run that was killed, would answer
// the tests in place of the lane's own, with other code and another database
async function assertFreePorts(envs) {
  for (const { APP_ORIGIN } of envs) {
    const answered = await fetch(APP_ORIGIN, {
      signal: AbortSignal.timeout(2_000),
    }).then(
      () => true,
      () => false,
    );

    if (answered) {
      throw new Error(
        `Já há um servidor em ${APP_ORIGIN}. Pare o \`npm run dev\` ou o servidor que ficou de outra rodada e rode os testes de novo.`,
      );
    }
  }
}

async function compose(...args) {
  await execFileAsync("docker", [
    "compose",
    "--file",
    "infra/compose.yaml",
    "--profile",
    "test-lanes",
    ...args,
  ]);
}

// The lane's `next dev`, in a process group of its own to stop with everything it starts. What it prints
// stays aside, shown only if it stops before the tests end.
function startServer(lane, env) {
  const child = spawn(
    process.execPath,
    [
      "node_modules/next/dist/bin/next",
      "dev",
      "--port",
      new URL(env.APP_ORIGIN).port,
    ],
    { env, detached: true, stdio: ["ignore", "pipe", "pipe"] },
  );
  const server = {
    lane,
    child,
    origin: env.APP_ORIGIN,
    output: "",
    stopping: false,
    crashed: false,
  };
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

async function waitUntilAnswering(server) {
  await retry(
    async (bail) => {
      if (server.crashed) {
        bail(
          new Error(
            `next dev da faixa ${server.lane} parou:\n${server.output}`,
          ),
        );
        return;
      }

      const response = await fetch(`${server.origin}/api/v1/status`);

      if (response.status !== 200) {
        throw new Error(`Status page returned ${response.status}`);
      }
    },
    { retries: 100, maxTimeout: 1000 },
  );
}

function running({ child }) {
  return child.exitCode === null && child.signalCode === null;
}

async function stopServer(server) {
  if (!running(server)) {
    return;
  }

  const exited = once(server.child, "exit");
  stopGroup(server);
  await exited;
}

function stopGroup(server) {
  if (running(server)) {
    server.stopping = true;
    process.kill(-server.child.pid, "SIGTERM");
  }
}
