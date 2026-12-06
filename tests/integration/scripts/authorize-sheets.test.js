import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import fakeGoogle from "#tests/fake-google.js";

let google;
let directory;

beforeAll(async () => {
  google = await fakeGoogle.start();
  directory = await mkdtemp(path.join(tmpdir(), "terene-authorize-"));
});

afterAll(async () => {
  await google.close();
  await rm(directory, { recursive: true, force: true });
});

beforeEach(() => {
  google.reset();
});

// Runs `npm run sheets:authorize` against the fake Google, without opening a browser
function authorize(...args) {
  const script = spawn(
    process.execPath,
    ["infra/scripts/authorize-sheets.js", "--no-browser", ...args],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let output = "";
  const collect = (chunk) => {
    output += chunk;
  };
  script.stdout.on("data", collect);
  script.stderr.on("data", collect);

  const exited = once(script, "exit").then(([code]) => code);
  const address = new Promise((resolve, reject) => {
    const onData = () => {
      const match =
        /^(http:\/\/127\.0\.0\.1:4020\/o\/oauth2\/v2\/auth\?\S+)$/m.exec(
          output,
        );

      if (match) {
        script.stdout.off("data", onData);
        resolve(match[1]);
      }
    };
    script.stdout.on("data", onData);
    exited.then(() => reject(new Error(`Script exited:\n${output}`)));
  });
  // A script that stops early never prints the address; the tests that expect it await it
  address.catch(() => {});

  return { address, exited, output: () => output };
}

// What the browser does: Google's page redirects to the script's loopback server
async function approve(address) {
  const consent = await fetch(address, { redirect: "manual" });
  expect(consent.status).toBe(302);
  return fetch(consent.headers.get("location"));
}

function newRefreshToken() {
  return [...google.state.refreshTokens].find((token) =>
    token.startsWith("1//test-"),
  );
}

describe("npm run sheets:authorize", () => {
  describe("Person who edits the spreadsheet", () => {
    describe("Allowing the access on Google's page", () => {
      test("Saves the client and a refresh token in the env file and keeps its other lines", async () => {
        const envFile = path.join(directory, "allowed.env");
        await writeFile(
          envFile,
          "DATABASE_URL=keep-me\nGOOGLE_SHEETS_REFRESH_TOKEN=old-token\n",
        );
        const run = authorize("--save-to", envFile);

        const callback = await approve(await run.address);
        expect(callback.status).toBe(200);
        expect(await callback.text()).toContain(
          "Pronto. O Terene recebeu a autorização",
        );
        expect(await run.exited).toBe(0);

        const refreshToken = newRefreshToken();
        expect(await readFile(envFile, "utf8")).toBe(
          [
            "DATABASE_URL=keep-me",
            `GOOGLE_SHEETS_REFRESH_TOKEN=${refreshToken}`,
            `GOOGLE_SHEETS_CLIENT_ID=${process.env.GOOGLE_SHEETS_CLIENT_ID}`,
            `GOOGLE_SHEETS_CLIENT_SECRET=${process.env.GOOGLE_SHEETS_CLIENT_SECRET}`,
            "",
          ].join("\n"),
        );
        expect((await stat(envFile)).mode & 0o777).toBe(0o600);
        expect(run.output()).toContain(
          'A conta autorizada abre a planilha "Planilha de testes".',
        );
        expect(run.output()).not.toContain(refreshToken);
        expect(run.output()).not.toContain(
          process.env.GOOGLE_SHEETS_CLIENT_SECRET,
        );
      });

      test("Reads the client from the JSON Google gives for a desktop app", async () => {
        const clientFile = path.join(directory, "client.json");
        const envFile = path.join(directory, "from-json.env");
        await writeFile(
          clientFile,
          JSON.stringify({
            installed: {
              client_id: process.env.GOOGLE_SHEETS_CLIENT_ID,
              client_secret: process.env.GOOGLE_SHEETS_CLIENT_SECRET,
              redirect_uris: ["http://localhost"],
            },
          }),
        );
        const run = authorize("--client", clientFile, "--save-to", envFile);

        const callback = await approve(await run.address);
        expect(callback.status).toBe(200);
        expect(await run.exited).toBe(0);

        expect(await readFile(envFile, "utf8")).toContain(
          `GOOGLE_SHEETS_REFRESH_TOKEN=${newRefreshToken()}\n`,
        );
      });

      test("Ignores an answer that did not come from its own request", async () => {
        const envFile = path.join(directory, "forged.env");
        const run = authorize("--save-to", envFile);
        const address = new URL(await run.address);
        const redirectUri = address.searchParams.get("redirect_uri");

        const forged = await fetch(`${redirectUri}/?state=other&code=4/forged`);
        expect(forged.status).toBe(400);

        const callback = await approve(address.href);
        expect(callback.status).toBe(200);
        expect(await run.exited).toBe(0);
      });
    });

    describe("Refusing the access on Google's page", () => {
      test("Saves nothing", async () => {
        const envFile = path.join(directory, "refused.env");
        await writeFile(envFile, "DATABASE_URL=keep-me\n");
        google.state.denyAuthorization = true;
        const run = authorize("--save-to", envFile);

        const callback = await approve(await run.address);
        expect(callback.status).toBe(200);
        expect(await run.exited).toBe(1);

        expect(run.output()).toContain(
          "A autorização foi recusada no Google (access_denied). Nada foi salvo.",
        );
        expect(await readFile(envFile, "utf8")).toBe("DATABASE_URL=keep-me\n");
      });
    });

    describe("With a client that is not a desktop app", () => {
      test("Stops before opening Google's page", async () => {
        const clientFile = path.join(directory, "web-client.json");
        await writeFile(
          clientFile,
          JSON.stringify({
            web: { client_id: "web.apps.googleusercontent.com" },
          }),
        );
        const run = authorize(
          "--client",
          clientFile,
          "--save-to",
          path.join(directory, "web.env"),
        );

        expect(await run.exited).toBe(1);
        expect(run.output()).toContain(
          'não é do tipo "App para computador" (Desktop app)',
        );
        expect(google.state.requests).toEqual([]);
      });
    });
  });
});
