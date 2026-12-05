import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";

// Plays the external system in the tests, in the shape that tests/fake-source.profile.json describes.
// It runs inside the Jest process, so a test changes its answers directly while the worker, a process
// of its own, reads from it over HTTP.
const HOST = "127.0.0.1";
const PORT = 4010;

// Codes of tests/fake-source.profile.json
const STATUS = {
  awaiting: 101,
  inReview: 102,
  pending: 103,
  corrected: 104,
  approvedWithPending: 105,
  approved: 106,
  cancelled: 107,
  reviewedAwaitingBroker: 108,
  approvedByBroker: 109,
};

// A contract as the external system lists it
function sourceContract(id, overrides = {}) {
  return {
    id,
    development: { name: "Residencial Alfa" },
    unit: `QD 01 LT ${String(id).padStart(2, "0")}`,
    client: `Cliente ${id}`,
    seller: "vendedor.teste",
    broker: { name: "Corretor Teste" },
    reviewer: { name: "Conferente Teste" },
    sentAt: "2026-12-01T10:00:00",
    review: { status: STATUS.approved },
    ...overrides,
  };
}

async function start() {
  const login = process.env.SOURCE_LOGIN;
  const passwordDigest = createHash("md5")
    .update(process.env.SOURCE_PASSWORD)
    .digest("hex");

  const state = {};
  reset();

  function reset() {
    Object.assign(state, {
      contracts: [],
      rejectLogin: false,
      sessions: new Set(),
      // Requests to drop at the socket level, as a network failure
      requestsToDrop: 0,
      // Runs before each page is served: ({ pass, page }) => void
      onPage: null,
      passes: 0,
      signIns: 0,
      requests: [],
      listBodies: [],
    });
  }

  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) {
      body += chunk;
    }

    state.requests.push(`${request.method} ${request.url}`);

    if (state.requestsToDrop > 0) {
      state.requestsToDrop--;
      request.socket.destroy();
      return;
    }

    if (request.headers["x-client"] !== "terene-tests") {
      return send(response, 400, "text/plain", "Missing client header");
    }

    if (request.method === "POST" && request.url === "/sign-in") {
      return signIn(body, response);
    }

    if (request.method === "POST" && request.url === "/contracts") {
      return listContracts(request, body, response);
    }

    return send(response, 404, "text/plain", "Not found");
  });

  function signIn(body, response) {
    const form = new URLSearchParams(body);
    state.signIns++;

    const accepted =
      !state.rejectLogin &&
      form.get("user") === login &&
      form.get("password") === passwordDigest;

    if (!accepted) {
      return send(response, 200, "application/json", "null");
    }

    const session = randomUUID();
    state.sessions.add(session);
    response.setHeader("set-cookie", `session=${session}; path=/; HttpOnly`);

    // Like the real one, the answer describes the account, and the app must not keep any of it
    return send(
      response,
      200,
      "application/json",
      JSON.stringify({ name: "Robô de testes", email: "robot@example.com" }),
    );
  }

  function listContracts(request, body, response) {
    const session = /(?:^|;\s*)session=([^;]+)/.exec(
      request.headers.cookie ?? "",
    )?.[1];

    if (!state.sessions.has(session)) {
      // An expired session gets sent to the sign-in page
      response.writeHead(302, { location: "/sign-in-page" });
      return response.end();
    }

    const query = JSON.parse(body);
    state.listBodies.push(query);

    if (
      query.range !== "year" ||
      query.city !== process.env.SOURCE_CITY ||
      !Number.isInteger(query.page) ||
      !Number.isInteger(query.size)
    ) {
      return send(
        response,
        200,
        "application/json",
        JSON.stringify({ ok: false }),
      );
    }

    if (query.page === 1) {
      state.passes++;
    }

    state.onPage?.({ pass: state.passes, page: query.page });

    const total = state.contracts.length;
    const items = state.contracts.slice(
      (query.page - 1) * query.size,
      query.page * query.size,
    );

    return send(
      response,
      200,
      "application/json",
      JSON.stringify({
        ok: true,
        data: { items, pages: Math.ceil(total / query.size), total },
      }),
    );
  }

  function send(response, status, contentType, text) {
    response.writeHead(status, { "content-type": contentType });
    response.end(text);
  }

  server.listen(PORT, HOST);
  await once(server, "listening");

  return {
    state,
    reset,
    setContracts(contracts) {
      state.contracts = contracts;
    },
    expireSessions() {
      state.sessions.clear();
    },
    dropNextRequests(count) {
      state.requestsToDrop = count;
    },
    async close() {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    },
  };
}

const fakeSource = {
  STATUS,
  sourceContract,
  start,
};

export default fakeSource;
