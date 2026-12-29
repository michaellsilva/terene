import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";

// Plays the external system in the tests, in the shape that tests/fake-source.profile.json describes.
// It runs inside the test process (Vitest, or Playwright for the bot), so a test changes its answers
// directly while the worker, a process of its own, reads from it over HTTP.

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

// What the source's screen calls some of them: its search finds these words too. A contract without a
// review yet is waiting for one.
const STATUS_LABELS = {
  [STATUS.awaiting]: "Waiting for review",
  [STATUS.inReview]: "In review",
  [STATUS.pending]: "With pending items",
};

// The city of SOURCE_CITIES in .env.test
const CITY = { id: "10", name: "Cidade Alfa" };

// A contract as the external system lists it
function sourceContract(id, overrides = {}) {
  return {
    id,
    city: CITY,
    development: { id: 1, name: "Residencial Alfa" },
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

// A contract approved just now, as the external system writes the moment: without offset, in its time zone.
// The audit reads only the ones approved on the day of the run.
function approvedToday(id, overrides = {}) {
  const now = new Date()
    .toLocaleString("sv-SE", { timeZone: "America/Sao_Paulo" })
    .replace(" ", "T");

  return sourceContract(id, {
    review: { status: STATUS.approved, since: now },
    ...overrides,
  });
}

// Labels of tests/fake-source.profile.json
const REQUEST = {
  open: "Waiting for signatures",
  done: "Done",
  dropped: "Dropped",
};
const SIGNATURE = {
  signed: "Signed",
  waiting: "Waiting",
  notFound: "Not found",
};

// A contract in the list of signature requests, with the attendant's personal data around it like the
// real one: the app keeps only the codes and statuses
function sourceProposal(id, requests = [], { city = CITY.id } = {}) {
  return {
    id,
    city,
    client: `Cliente ${id}`,
    attendant: {
      name: "Conferente Teste",
      email: "conferente@example.com",
      document: "00000000000",
      passwordHash: "0123456789abcdef0123456789abcdef",
    },
    signing: {
      requests: requests.map(([number, state]) => ({
        number,
        state,
        vault: "vault-id",
      })),
    },
  };
}

// The signers of a request as the detail page lists them: [group, status]
function signers(...rows) {
  return rows.map(([group, status]) => ({ group, status }));
}

// Broker and buyer as given, the company's three still waiting
function signersOf({ broker, buyer }) {
  return signers(
    ["AGENT", broker],
    ["BUYER", buyer],
    ["ALFA - WITNESS", SIGNATURE.waiting],
    ["ALFA - SELLER", SIGNATURE.waiting],
    ["ALFA - ANNEX", SIGNATURE.waiting],
  );
}

// Someone who may receive a contract to review, as the list brings them
function attendant(userId, name, { online = false, isAttendant = true } = {}) {
  return {
    userId,
    user: {
      name,
      email: `${name.split(" ")[0].toLowerCase()}@example.com`,
      photo: "data:image/png;base64,AAAA",
    },
    isOnline: online,
    lastSeenAt: "2026-12-13T10:00:00",
    isAttendant,
    isAdmin: false,
    isBroker: !isAttendant,
  };
}

// Codes of tests/fake-source.profile.json for a contract's integrations with the ERP: the deleted and
// the cancelled ones do not count
const INTEGRATION = {
  active: 91,
  confirmed: 92,
  deleted: 93,
  cancelled: 94,
  sold: 95,
};

// A contract in the ERP, as the list of proposals shows it
function integration(code, status = INTEGRATION.confirmed) {
  return {
    number: 9000 + code,
    state: status,
    company: 3,
    work: "OBRA1",
    sale: 9000 + code,
  };
}

// An installment of the ERP: of the broker's commission ("CM") unless another type is given
function installment(
  number,
  { kind = "CM", value = 1350.5, due = "2027-01-10", billCode = null } = {},
) {
  return {
    number,
    kind,
    general: `${number}/3`,
    value,
    due: `${due}T00:00:00`,
    billCode,
    bank: billCode ? 341 : null,
  };
}

// A notice of the account's notification center, with a person's name and the text of the message
// around what the app keeps. With a contract it leads to that contract's chat; without, elsewhere.
const NOTICE = { message: 1, requestStatus: 2, credit: 6 };

function notice(id, { contract = null, kind = NOTICE.message, at } = {}) {
  return {
    id,
    kind,
    title: contract
      ? `Corretor Teste - Sale #${contract}`
      : `Credit policy ${70000 + id}`,
    summary: "Cliente Fulano de Tal assinou, pode aprovar",
    link: contract ? `/review?chat=${contract}` : `/proposals-page?sale=${id}`,
    at: at ?? "2026-12-13 10:00:00",
    readAt: null,
  };
}

// Codes of tests/fake-source.profile.json for the chat
const CHAT = { text: 10, request: 11, requestStatus: 12 };
// The tabs of the form of a review and the verdicts each one takes. SEND_BACK is the section of the
// profile's "writes" that sends a contract back to its broker through that form: only the tests that
// start a worker with it in the profile have the step.
const REVIEW_TABS = ["person", "address", "contacts", "sale"];
const TAB_VERDICT = { approved: 1, refused: 2 };
const SEND_BACK = {
  state: {
    path: "/review-state",
    body: { sale: "{contract}" },
    bodyFormat: "json",
    fields: {
      status: "data.status",
      verdicts: "data.tabs",
      comments: "data.comments",
      ready: "data.canReturn",
    },
    open: [STATUS.inReview],
  },
  tabs: REVIEW_TABS,
  verdict: {
    path: "/review-tab",
    body: {
      sale: "{contract}",
      tab: "{tab}",
      verdict: { status: "{verdict}" },
    },
    bodyFormat: "json",
    success: "ok",
    message: "message",
    ...TAB_VERDICT,
  },
  comment: {
    path: "/review-comment",
    body: {
      sale: "{contract}",
      tab: "{tab}",
      field: "{field}",
      text: "{text}",
    },
    bodyFormat: "json",
    success: "ok",
    message: "message",
    index: "data.index",
    // Short, for a test to see what does not fit in one comment go in another
    maxLength: 60,
  },
  request: {
    path: "/chat-send",
    body: { module: 1, key: "{contract}", kind: 11, payload: "{payload}" },
    bodyFormat: "form",
    success: "ok",
    message: "message",
    payload: {
      field: "{label}",
      note: "{text}",
      level: 2,
      timeline: "{index}",
    },
  },
  send: {
    path: "/review-return",
    body: { sale: "{contract}", toBroker: true },
    bodyFormat: "json",
    success: "ok",
    message: "message",
  },
  places: {
    mother_name: { tab: "person", field: "mother", label: "Person › Mother" },
    spouse: {
      tab: "person",
      field: "marital",
      label: "Person › Marital status",
    },
    "missing_attachment:identity": {
      tab: "person",
      field: "idNumber",
      label: "Person › Identity number",
    },
    "missing_attachment:address_proof": {
      tab: "address",
      field: "street",
      label: "Address › Street",
    },
    second_address: {
      tab: "address",
      field: "street",
      label: "Address › Street",
    },
    reference_contacts: {
      tab: "contacts",
      field: "references",
      label: "Contacts › References",
    },
  },
  other: { tab: "person", field: "name", label: "Person › Name" },
};
const AUTHOR = { reviewer: 20, admin: 21, broker: 22 };
const REQUEST_STATE = { open: 31, inProgress: 32, resolved: 33, cancelled: 34 };
const ROBOT = "Robo Revisor";

// A chat message as the external system sends it: the time without offset, in the system's time zone,
// and the person's name and text around what the app keeps
function chatMessage(
  id,
  { kind, role, name, at, body = null, payload = null },
) {
  return {
    id,
    kind,
    author: { role, name, avatar: null },
    at,
    body,
    payload: payload && JSON.stringify(payload),
    readAt: at,
  };
}

function chatText(
  id,
  at,
  { role = AUTHOR.broker, name = "Corretor Teste", body },
) {
  return chatMessage(id, { kind: CHAT.text, role, name, at, body });
}

// A correction request card: the field and what the reviewer asks, in capitals as the reviewers write
function correctionRequest(
  id,
  at,
  { field, role = AUTHOR.admin, name = "Conferente Teste", note },
) {
  return chatMessage(id, {
    kind: CHAT.request,
    role,
    name,
    at,
    payload: {
      field,
      note: note ?? "ENVIAR O DOCUMENTO DE NOVO",
      level: 2,
      timeline: 0,
    },
  });
}

function requestStatusChange(
  id,
  at,
  { requestId, state, role = AUTHOR.broker, name = "Corretor Teste" },
) {
  return chatMessage(id, {
    kind: CHAT.requestStatus,
    role,
    name,
    at,
    payload: { requestId, state },
  });
}

// The automatic reviewer's state message, in the fake template: greeting, lists under headers, and the
// client's and signers' names in the middle of it
function robotState(
  id,
  at,
  {
    missing = [],
    fix = [],
    signers: toSign = [],
    clear = false,
    client = "Cliente Secreto",
  },
) {
  const lines = [
    `Hello, Corretor Teste! Review of contract ${id} (${client}):`,
  ];

  if (clear) {
    lines.push("All clear on the documents.");
  }

  for (const [header, items] of [
    ["MISSING:", missing],
    ["TO FIX:", fix],
    ["Contract went out for signing and is STILL TO SIGN:", toSign],
  ]) {
    if (items.length > 0) {
      lines.push(
        header,
        ...items.map((item, index) => `${index + 1}) ${item}.`),
      );
    }
  }

  lines.push("", "After fixing, send it back to review.");

  return chatMessage(id, {
    kind: CHAT.text,
    role: AUTHOR.admin,
    name: ROBOT,
    at,
    body: lines.join("\n"),
  });
}

// A robot's request card, repeated each round; its state message is what counts
function robotRequest(id, at, { field }) {
  return correctionRequest(id, at, { field, name: ROBOT, note: "Round card" });
}

// Codes of tests/fake-source.profile.json for the registration of a client
const PERSON = { person: 1, company: 2 };
const PHONE = { mobile: 60, reference: 61 };
const LINKED = { spouse: 80, representative: 81 };
const FILE = {
  identity: 70,
  driverLicense: 71,
  taxId: 72,
  addressProof: 73,
  birthCertificate: 74,
  marriageCertificate: 75,
  annotation: 76,
  spouseIdentity: 77,
  other: 78,
  // A type the profile does not list
  unlisted: 79,
  // A company's articles of association
  articles: 83,
};

// An attachment is its type alone, or { type, content, url, sentAt }: content are the bytes of its file
// (tests/fake-documents.js makes them), url another address for it and sentAt when it was sent, which
// the file host tells in Last-Modified
function typeOf(file) {
  return typeof file === "object" ? file.type : file;
}

// The registration of the client of contract `id` as the external system keeps it, with nothing for the
// audit to find: a single person, the second address filled in, two reference contacts and the three
// documents attached. The personal data around what the app reads is there like in the real one, and the
// app must keep none of it.
function sourcePerson(id, overrides = {}) {
  return {
    document: `9${String(id).padStart(10, "0")}`,
    name: `Cliente ${id}`,
    seller: "vendedor.teste",
    kind: PERSON.person,
    born: "01/02/1990",
    marital: "Single",
    regime: "",
    idNumber: "1234567",
    idIssuer: "SSP/AL",
    mother: `Mãe do Cliente ${id}`,
    job: "Analista",
    email: `cliente${id}@example.com`,
    origin: 3,
    home: { street: "Rua Um", number: "10", zip: "57000000" },
    other: { street: "Rua Dois", number: "20", zip: "57000001" },
    phones: [
      { type: PHONE.mobile, number: "82999990000" },
      { type: PHONE.reference, number: "82999990001" },
      { type: PHONE.reference, number: "82999990002" },
    ],
    linked: [],
    files: [FILE.identity, FILE.addressProof, FILE.birthCertificate],
    ...overrides,
  };
}

async function start() {
  // Where the worker looks for it: the SOURCE_URL of .env.test, unless the environment gives another
  const address = new URL(process.env.SOURCE_URL);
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
      // Runs before each page is served: ({ pass, page, city }) => void. The passes count every city.
      onPage: null,
      passes: 0,
      signIns: 0,
      requests: [],
      // Every request, from when it arrived to when its answer ended ({ start, end }, in ms), and the most
      // open at once
      timeline: [],
      inFlight: 0,
      maxInFlight: 0,
      listBodies: [],
      // Codes searched in the contract list and in the list of signature requests
      searches: [],
      // Runs before each search of the contract list is answered, which waits for it:
      // ({ text, page, city }) => void
      onSearch: null,
      proposals: [],
      // The city of each page of the list of signature requests
      signatureCities: [],
      // Request number to its signers
      signatures: new Map(),
      // Request numbers whose detail answers with an error, and the HTTP status of it
      failingDetails: new Map(),
      detailRequests: [],
      detailsInFlight: 0,
      maxDetailsInFlight: 0,
      // Milliseconds each detail takes, to see two at a time
      detailDelay: 0,
      // Runs before each detail is served: (request) => void
      onDetail: null,
      // Contract code to its chat messages
      chats: new Map(),
      // Contract codes whose chat answers with an error, and the HTTP status of it
      failingChats: new Map(),
      chatRequests: [],
      // Milliseconds each chat takes, to stop the worker in the middle
      chatDelay: 0,
      // Runs before each chat is served, before the session is checked: (code) => void
      onChat: null,
      // The token of the last form of a registration served, what a save of one answers in the place of
      // its own answer ({ message }) and what runs on the person once it is saved
      formToken: null,
      personSaveAnswer: null,
      onPersonSave: null,
      // The clients' registrations, as sourcePerson makes them
      people: [],
      // The name and the seller of each search for a person
      peopleSearches: [],
      // The documents whose registration and attachments were read
      personRequests: [],
      fileRequests: [],
      // Each file asked for: its path and the cookie that came with the request, if any
      fileDownloads: [],
      // The files whose headers alone were asked for
      fileChecks: [],
      // Documents whose registration answers with an error, and the HTTP status of it
      failingPeople: new Map(),
      // Milliseconds each registration takes, to stop the worker in the middle
      personDelay: 0,
      // Every write call received, in order: { kind, contract, ... }
      writes: [],
      // The form of each contract's review, by the contract's code: { verdicts, comments }, the verdict
      // of each tab and the comments on its fields
      reviewForms: new Map(),
      // What a part of that form answers in the place of its own answer, by the kind of the write
      // ("verdict", "comment", "request", "return"): { message } refuses it
      formAnswers: {},
      // The answer of the approval: null approves (the contract becomes approved), { message } refuses
      approveAnswer: null,
      // Whether an accepted approval changes the contract's status in the list
      approveChangesStatus: true,
      // A write that is carried out but never answered, as when the connection drops
      dropWriteAnswer: false,
      // Contract code to the documents of its sale: [{ id, digitalSignature }]
      documents: new Map(),
      // Contract code to the signers its document's page marks: [{ order, checked, email }]
      signers: new Map(),
      // The answer of the request to sign, when it is not "OK"
      startAnswer: null,
      // An "OK" sent as a JSON string, as a JSON answer would bring it
      startAnswerAsJson: false,
      // The reads made to send a contract to be signed
      signingReads: [],
      // Who may receive a contract awaiting review, with the personal data around it like the real one
      attendants: [
        attendant(501, "Paula Conferente", { online: true }),
        attendant(502, "Rafael Conferente"),
        attendant(503, "Corretor Qualquer", { isAttendant: false }),
      ],
      // The list of a city that has one of its own, by the city's code
      cityAttendants: new Map(),
      // The contract codes whose list of attendants was read
      attendantReads: [],
      // The HTTP status the list of attendants answers with, when the source refuses it
      attendantsFailure: null,
      // How many contracts each person may have in review at once: the limit of whoever has none of
      // their own (null: no limit), each person's own by userId, and the teams of each by userId
      reviewLimits: { general: null, own: {}, teams: {} },
      // How many times the limits were read
      limitReads: 0,
      // The answer of the other writes that answer JSON: null takes them, { message } refuses
      approveWithPendingAnswer: null,
      assignAnswer: null,
      // The answer of a cancellation, when it is not an empty 200
      cancelAnswer: null,
      // The robot's own account in the review: who has a contract the bot takes
      account: { userId: 500, name: "Robô de Testes" },
      // The answers of the bot's own writes: null takes them, { message } refuses
      takeAnswer: null,
      releaseAnswer: null,
      chatAnswer: null,
      integrateAnswer: null,
      // Whether an accepted release changes the contract in the list
      releaseChangesStatus: true,
      // The contract was in the ERP from an earlier send: the answer says so, and only its link is made
      integrationExisted: false,
      // Contract code to its integrations with the ERP: [{ number, state }]. A contract without an
      // entry was sent already, as the ones a stand sends before the review.
      integrations: new Map(),
      // Contract codes the source only sends to the ERP once their review is approved
      integratesAfterReview: new Set(),
      // Whether an integration the source took shows in the list
      integrationShows: true,
      // Contract code to its installments in the ERP, the PDF of a bill, what refuses the next one
      // ({ message }) and the reads of the ERP, in order: "proposal", "sale" or "file"
      installments: new Map(),
      billContent: "%PDF-1.7 boleto",
      billAnswer: null,
      erpRequests: [],
      // The account's notices, newest first, and how many times the list was read
      notifications: [],
      notificationReads: 0,
    });
  }

  const server = createServer(async (request, response) => {
    const span = { start: performance.now(), end: null };
    state.timeline.push(span);
    state.inFlight++;
    state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
    response.once("close", () => {
      span.end = performance.now();
      state.inFlight--;
    });

    const chunks = [];

    for await (const chunk of request) {
      chunks.push(chunk);
    }

    const raw = Buffer.concat(chunks);
    const body = raw.toString();

    state.requests.push(`${request.method} ${request.url}`);

    if (state.requestsToDrop > 0) {
      state.requestsToDrop--;
      request.socket.destroy();
      return;
    }

    // The files are read as from a file host: no header of the client, no session
    if (
      ["GET", "HEAD"].includes(request.method) &&
      request.url.startsWith("/files/")
    ) {
      return personFile(request, response);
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

    if (request.method === "POST" && request.url === "/proposals") {
      return listProposals(request, body, response);
    }

    if (request.method === "POST" && request.url === "/signing-status") {
      return signingStatus(request, body, response);
    }

    if (request.method === "GET" && request.url.startsWith("/chat?")) {
      return chat(request, response);
    }

    if (request.method === "GET" && request.url.startsWith("/people?")) {
      return searchPeople(request, response);
    }

    if (request.method === "POST" && request.url === "/person") {
      return person(request, body, response);
    }

    if (request.method === "POST" && request.url === "/person-files") {
      return personFiles(request, body, response);
    }

    if (request.method === "POST" && request.url === "/approve") {
      return approve(request, body, response);
    }

    if (request.method === "POST" && request.url === "/approve-with-pending") {
      return approveWithPending(request, body, response);
    }

    if (request.method === "POST" && request.url === "/attendants") {
      return listAttendants(request, body, response);
    }

    if (request.method === "POST" && request.url === "/limits") {
      return listLimits(request, response);
    }

    if (request.method === "POST" && request.url === "/assign") {
      return assign(request, body, response);
    }

    if (request.method === "POST" && request.url === "/cancel-signing") {
      return cancelSigning(request, body, response);
    }

    if (request.method === "GET" && request.url.startsWith("/sales/")) {
      return sale(request, response);
    }

    if (request.method === "POST" && request.url === "/signers") {
      return signingPage(request, body, response);
    }

    if (request.method === "POST" && request.url === "/start-signing") {
      return startSigning(request, body, response);
    }

    if (request.method === "GET" && request.url.startsWith("/notifications?")) {
      return listNotifications(request, response);
    }

    if (request.method === "POST" && request.url === "/chat-send") {
      return chatSend(request, raw, response);
    }

    if (request.method === "POST" && request.url.startsWith("/erp/")) {
      return erp(request, body, response);
    }

    if (request.method === "POST" && request.url === "/integrate") {
      return integrate(request, body, response);
    }

    if (request.method === "POST" && request.url === "/review-state") {
      return reviewState(request, body, response);
    }

    if (request.method === "POST" && request.url === "/review-tab") {
      return reviewTab(request, body, response);
    }

    if (request.method === "POST" && request.url === "/review-comment") {
      return reviewComment(request, body, response);
    }

    if (request.method === "POST" && request.url === "/review-return") {
      return reviewReturn(request, body, response);
    }

    if (request.method === "GET" && request.url === "/person-form") {
      return personForm(request, response);
    }

    if (request.method === "POST" && request.url === "/person-save") {
      return personSave(request, body, response);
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

  function hasSession(request) {
    const session = /(?:^|;\s*)session=([^;]+)/.exec(
      request.headers.cookie ?? "",
    )?.[1];

    return state.sessions.has(session);
  }

  // An expired session gets sent to the sign-in page
  function redirectToSignIn(response) {
    response.writeHead(302, { location: "/sign-in-page" });
    return response.end();
  }

  function listProposals(request, body, response) {
    if (!hasSession(request)) {
      return redirectToSignIn(response);
    }

    const form = new URLSearchParams(body);
    const offset = Number(form.get("offset"));
    const limit = Number(form.get("limit"));
    const search = form.get("q");

    if (
      search === null ||
      !form.get("city") ||
      form.get("days") !== "366" ||
      !Number.isInteger(offset) ||
      !Number.isInteger(limit) ||
      limit < 1
    ) {
      return send(response, 400, "text/plain", "Bad request");
    }

    state.signatureCities.push(form.get("city"));

    // Each city has its own list, as in the real one
    const inCity = state.proposals.filter(
      (proposal) => proposal.city === form.get("city"),
    );
    const found = search
      ? inCity.filter((proposal) => String(proposal.id).includes(search))
      : inCity;

    if (search) {
      state.searches.push(search);
    }

    return send(
      response,
      200,
      "application/json",
      JSON.stringify({
        rows: found.slice(offset, offset + limit).map((proposal) => ({
          ...proposal,
          integrations: state.integrations.get(proposal.id) ?? [
            integration(proposal.id),
          ],
          product: {
            name: "Lote",
            integratesBeforeReview: !state.integratesAfterReview.has(
              proposal.id,
            ),
          },
        })),
        count: found.length,
      }),
    );
  }

  async function signingStatus(request, body, response) {
    if (!hasSession(request)) {
      return redirectToSignIn(response);
    }

    const number = Number(new URLSearchParams(body).get("request"));
    state.detailRequests.push(number);
    state.detailsInFlight++;
    state.maxDetailsInFlight = Math.max(
      state.maxDetailsInFlight,
      state.detailsInFlight,
    );

    try {
      state.onDetail?.(number);

      if (state.detailDelay > 0) {
        await new Promise((resolve) => setTimeout(resolve, state.detailDelay));
      }

      if (state.failingDetails.has(number)) {
        return send(
          response,
          state.failingDetails.get(number),
          "text/html",
          "<html><body>Erro</body></html>",
        );
      }

      // The page names and reaches each signer, and the app must keep none of it
      const rows = (state.signatures.get(number) ?? [])
        .map(
          ({ group, status }, index) => `
            <li>
              <span class="name">Signatário ${index + 1} da Silva</span>
              <span class="email">signatario${index + 1}@example.com</span>
              <span class="phone">(82) 99999-000${index}</span>
              <span class="group">${group}</span>
              <span class="state">${status}</span>
            </li>`,
        )
        .join("");

      return send(
        response,
        200,
        "text/html; charset=utf-8",
        `<!doctype html><div id="signing"><h3>Request ${number}</h3><ul class="signers">${rows}</ul></div>`,
      );
    } finally {
      state.detailsInFlight--;
    }
  }

  async function chat(request, response) {
    const query = new URL(request.url, address.origin).searchParams;
    const code = Number(query.get("key"));

    if (
      query.get("module") !== "1" ||
      query.get("size") !== "500" ||
      !Number.isInteger(code)
    ) {
      return send(response, 400, "text/plain", "Bad request");
    }

    state.onChat?.(code);

    if (!hasSession(request)) {
      return redirectToSignIn(response);
    }

    state.chatRequests.push(code);

    if (state.chatDelay > 0) {
      await new Promise((resolve) => setTimeout(resolve, state.chatDelay));
    }

    if (state.failingChats.has(code)) {
      return send(
        response,
        state.failingChats.get(code),
        "text/plain",
        "Server error",
      );
    }

    return send(
      response,
      200,
      "application/json",
      JSON.stringify({
        ok: true,
        error: null,
        messages: state.chats.get(code) ?? [],
      }),
    );
  }

  // Like the real one, the search finds the name inside longer names, and lists each person with the
  // document and the phone
  function searchPeople(request, response) {
    if (!hasSession(request)) {
      return redirectToSignIn(response);
    }

    const query = new URL(request.url, address.origin).searchParams;
    const name = query.get("name");
    const seller = query.get("seller");

    if (!name || seller === null || query.get("document") !== "") {
      return send(response, 400, "text/plain", "Bad request");
    }

    state.peopleSearches.push({ name, seller });

    return send(
      response,
      200,
      "application/json",
      JSON.stringify({
        result: state.people
          .filter(
            (candidate) =>
              candidate.name.toUpperCase().includes(name.toUpperCase()) &&
              (seller === "" || candidate.seller === seller),
          )
          .map((found) => ({
            name: found.name,
            document: found.document,
            seller: found.seller,
            phone: found.phones[0]?.number ?? null,
            files: found.files.length,
          })),
      }),
    );
  }

  async function person(request, body, response) {
    if (!hasSession(request)) {
      return redirectToSignIn(response);
    }

    const document = new URLSearchParams(body).get("document");
    state.personRequests.push(document);

    if (state.personDelay > 0) {
      await new Promise((resolve) => setTimeout(resolve, state.personDelay));
    }

    if (state.failingPeople.has(document)) {
      return send(
        response,
        state.failingPeople.get(document),
        "text/plain",
        "Server error",
      );
    }

    const found = state.people.find(
      (candidate) => candidate.document === document,
    );
    // Every phone comes with its extension, null when it has none
    const registration = found && {
      ...found,
      phones: Array.isArray(found.phones)
        ? found.phones.map((phone) => ({ extension: null, ...phone }))
        : found.phones,
    };
    delete registration?.files;

    return send(
      response,
      200,
      "application/json",
      JSON.stringify({ result: registration ?? null }),
    );
  }

  // The attachments of a person: the type and where the file is
  function personFiles(request, body, response) {
    if (!hasSession(request)) {
      return redirectToSignIn(response);
    }

    const document = new URLSearchParams(body).get("document");
    state.fileRequests.push(document);
    const found = state.people.find(
      (candidate) => candidate.document === document,
    );

    return send(
      response,
      200,
      "application/json",
      JSON.stringify(
        (found?.files ?? []).map((file, index) => ({
          id: index + 1,
          type: { id: typeOf(file), name: `Type ${typeOf(file)}` },
          url: file.url ?? `${address.origin}/files/${document}/${index + 1}`,
        })),
      ),
    );
  }

  // The file of an attachment: the bytes the test gave it ({ type, content }), or nothing for an
  // attachment that is only a type
  function personFile(request, response) {
    const [, , document, number] = request.url.split("/");
    const headersOnly = request.method === "HEAD";
    (headersOnly ? state.fileChecks : state.fileDownloads).push({
      path: request.url,
      cookie: request.headers.cookie ?? null,
    });
    const file = state.people.find(
      (candidate) => candidate.document === document,
    )?.files[Number(number) - 1];

    if (file === undefined || (!headersOnly && !file.content)) {
      return send(response, 404, "text/plain", "Not found");
    }

    response.writeHead(200, {
      "content-type": "application/octet-stream",
      "content-length": file.content?.length ?? 0,
      ...(file.sentAt && {
        "last-modified": new Date(file.sentAt).toUTCString(),
      }),
    });
    response.end(headersOnly ? undefined : file.content);
  }

  async function listContracts(request, body, response) {
    if (!hasSession(request)) {
      return redirectToSignIn(response);
    }

    const query = JSON.parse(body);
    state.listBodies.push(query);

    if (
      query.range !== "year" ||
      typeof query.city !== "string" ||
      query.city === "" ||
      typeof query.text !== "string" ||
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

    if (query.text) {
      state.searches.push(query.text);
      await state.onSearch?.(query);
    } else {
      if (query.page === 1) {
        state.passes++;
      }

      // It may change the list, so the page is cut after it
      state.onPage?.({
        pass: state.passes,
        page: query.page,
        city: query.city,
      });
    }

    // Each city has its own list. Like the real one, the search finds the code inside other numbers
    // too, and the words of any column: the status and the development.
    const inCity = state.contracts.filter(
      (contract) => contract.city.id === query.city,
    );
    const found = query.text
      ? inCity.filter((contract) =>
          [
            String(contract.id),
            STATUS_LABELS[contract.review?.status ?? STATUS.awaiting] ?? "",
            contract.development.name,
          ].some((column) => column.includes(query.text)),
        )
      : inCity;

    const total = found.length;
    const items = found.slice(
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

  // The blank form of a registration: its page carries the token a save has to send back
  function personForm(request, response) {
    if (!hasSession(request)) {
      return redirectToSignIn(response);
    }

    state.formToken = randomUUID();

    return send(
      response,
      200,
      "text/html",
      `<form id="person"><input type="hidden" name="token" value="${state.formToken}"><input name="Name"></form>`,
    );
  }

  // The save of a registration, which takes all of it: what is not in the body is lost, as in the real
  // one. The people linked go in the same save, each with what their own registration says; the phones
  // that come with each of them are the client's own, and are not kept. Kept in state.writes with the
  // body as it came.
  function personSave(request, body, response) {
    if (!hasSession(request)) {
      return redirectToSignIn(response);
    }

    const form = new URLSearchParams(body);
    const fields = Object.fromEntries(form);
    const token = request.headers["x-form-token"] ?? null;
    state.writes.push({ kind: "person-save", token, fields });

    const found = state.people.find(
      (candidate) => candidate.document === form.get("Document"),
    );
    const refused =
      state.personSaveAnswer ??
      (token !== state.formToken || token === null
        ? { message: "The form expired." }
        : found
          ? null
          : { message: "Nobody has this document." });

    if (!refused) {
      const text = (name) => form.get(name) ?? "";
      const born = (value) =>
        value === "" ? "" : value.split("-").reverse().join("/");
      const address = (index) => ({
        street: text(`Addresses[${index}][Street]`),
        number: text(`Addresses[${index}][Number]`),
        zip: text(`Addresses[${index}][Zip]`),
      });
      const countOf = (list) =>
        new Set(
          [...form.keys()]
            .filter((name) => name.startsWith(`${list}[`))
            .map((name) => name.slice(list.length + 1).split("]")[0]),
        ).size;
      const phoneCodes = Object.fromEntries(
        Object.entries(PHONE).map(([name, code]) => [name, code]),
      );

      Object.assign(found, {
        name: text("Name"),
        born: born(text("Born")),
        marital: text("Marital"),
        regime: text("Regime"),
        idNumber: text("IdNumber"),
        idIssuer: text("IdIssuer"),
        mother: text("Mother"),
        job: text("Job"),
        email: text("Email"),
        origin: Number(text("Origin")),
        home: address(0),
        other: address(1),
        phones: Array.from({ length: countOf("Phones") }, (_, index) => ({
          type: phoneCodes[text(`Phones[${index}][Type]`).toLowerCase()],
          number: text(`Phones[${index}][Number]`),
          ...(form.has(`Phones[${index}][Extension]`) && {
            extension: text(`Phones[${index}][Extension]`),
          }),
        })),
        linked: Array.from({ length: countOf("Linked") }, (_, index) => ({
          document: text(`Linked[${index}][Document]`),
          role: Number(text(`Linked[${index}][Role]`)),
        })),
      });

      for (const [index, link] of found.linked.entries()) {
        const person = state.people.find(
          (candidate) => candidate.document === link.document,
        );

        if (person) {
          Object.assign(person, {
            name: text(`Linked[${index}][Name]`),
            born: born(text(`Linked[${index}][Born]`)),
            idNumber: text(`Linked[${index}][IdNumber]`),
            idIssuer: text(`Linked[${index}][IdIssuer]`),
            mother: text(`Linked[${index}][Mother]`),
            job: text(`Linked[${index}][Job]`),
          });
        }
      }

      // What the real one does on its own to a registration it saves, when a test says so
      state.onPersonSave?.(found);
    }

    return jsonAnswer(request, response, refused);
  }

  // The write calls, which the app sends only with SOURCE_WRITES=on. Each one is kept in state.writes.
  function approve(request, body, response) {
    if (!hasSession(request)) {
      return redirectToSignIn(response);
    }

    const { codes, byAdmin } = JSON.parse(body);
    state.writes.push({ kind: "approve", codes, byAdmin });

    if (state.approveAnswer) {
      return send(
        response,
        200,
        "application/json",
        JSON.stringify({
          ok: false,
          message: state.approveAnswer.message,
          data: { failures: state.approveAnswer.failures ?? [] },
        }),
      );
    }

    if (state.approveChangesStatus) {
      for (const contract of state.contracts) {
        if (codes.includes(contract.id)) {
          contract.review = { ...contract.review, status: STATUS.approved };
        }
      }
    }

    if (state.dropWriteAnswer) {
      request.socket.destroy();
      return;
    }

    return send(
      response,
      200,
      "application/json",
      JSON.stringify({ ok: true, message: null, data: { failures: [] } }),
    );
  }

  // A JSON write: { ok, message, data: { failures } }, refused with the answer given
  function jsonAnswer(request, response, refused) {
    if (state.dropWriteAnswer) {
      request.socket.destroy();
      return;
    }

    return send(
      response,
      200,
      "application/json",
      JSON.stringify(
        refused
          ? {
              ok: false,
              message: refused.message,
              data: { failures: refused.failures ?? [] },
            }
          : { ok: true, message: null, data: { failures: [] } },
      ),
    );
  }

  function approveWithPending(request, body, response) {
    if (!hasSession(request)) {
      return redirectToSignIn(response);
    }

    const { code } = JSON.parse(body);
    state.writes.push({ kind: "approve-with-pending", code });

    if (!state.approveWithPendingAnswer) {
      const contract = state.contracts.find((item) => item.id === code);

      if (contract) {
        contract.review = {
          ...contract.review,
          status: STATUS.approvedWithPending,
        };
      }
    }

    return jsonAnswer(request, response, state.approveWithPendingAnswer);
  }

  // Who may receive a contract: the list of its city, when a test gives it one of its own
  function attendantsOf(code) {
    const contract = state.contracts.find((item) => item.id === code);
    return (
      state.cityAttendants.get(String(contract?.city.id)) ?? state.attendants
    );
  }

  // Everyone who may receive the contract, the brokers included, with an e-mail and a photo around them
  function listAttendants(request, body, response) {
    if (!hasSession(request)) {
      return redirectToSignIn(response);
    }

    const { sale: code } = JSON.parse(body);
    state.attendantReads.push(code);

    if (state.attendantsFailure !== null) {
      return send(response, state.attendantsFailure, "text/plain", "Refused");
    }

    return send(
      response,
      200,
      "application/json",
      JSON.stringify({ ok: true, data: attendantsOf(code) }),
    );
  }

  // The limits of contracts in review at once: a row for each person in each of their teams (one row
  // for whoever is in none), each with the person's whole record, every team of theirs included, around
  // the limit like the real one
  function listLimits(request, response) {
    if (!hasSession(request)) {
      return redirectToSignIn(response);
    }

    state.limitReads++;
    const { general, own, teams } = state.reviewLimits;
    const listed = new Map(
      [state.attendants, ...state.cityAttendants.values()]
        .flat()
        .map((person) => [person.userId, person]),
    );
    const users = [...listed.values()].flatMap((person) => {
      const memberships = (teams[person.userId] ?? []).map((name, index) => ({
        teamId: index + 1,
        team: { name },
      }));

      return (memberships.length > 0 ? memberships : [null]).map(() => ({
        userId: person.userId,
        isOnline: person.isOnline,
        user: {
          ...person.user,
          document: "00000000000",
          passwordHash: "0123456789abcdef0123456789abcdef",
          maxReviews: own[person.userId] ?? null,
          memberships,
        },
      }));
    });

    return send(
      response,
      200,
      "application/json",
      JSON.stringify({ ok: true, data: { general, users } }),
    );
  }

  // The contract goes to the attendant: in review, with their name. Refused, like the real one, when
  // the attendant already has as many contracts in review as their limit.
  function assign(request, body, response) {
    if (!hasSession(request)) {
      return redirectToSignIn(response);
    }

    const { sale: code, take, user } = JSON.parse(body);

    if (user === null) {
      return take
        ? takeForAccount(request, code, response)
        : releaseToQueue(request, code, response);
    }

    state.writes.push({ kind: "assign", sale: code, take, user });
    const contract = state.contracts.find((item) => item.id === code);
    const chosen = attendantsOf(code).find((item) => item.userId === user);
    const limit = state.reviewLimits.own[user] ?? state.reviewLimits.general;
    const inReview = state.contracts.filter(
      (item) =>
        item.review?.status === STATUS.inReview &&
        (item.reviewer?.id === undefined
          ? item.reviewer?.name === chosen?.user.name
          : item.reviewer.id === user),
    ).length;
    const refused =
      state.assignAnswer ??
      (chosen && limit !== null && inReview >= limit
        ? {
            message:
              "O usuário já atingiu o máximo de conferências simultâneas.",
          }
        : null);

    if (!refused && contract && chosen) {
      contract.review = { ...contract.review, status: STATUS.inReview };
      contract.reviewer = { id: user, name: chosen.user.name };
    }

    return jsonAnswer(request, response, refused);
  }

  // Without a user the contract goes to the account that asks: in review, with its name. Refused when
  // the contract is not awaiting review any more.
  function takeForAccount(request, code, response) {
    state.writes.push({ kind: "take", sale: code });
    const contract = state.contracts.find((item) => item.id === code);
    const refused =
      state.takeAnswer ??
      (contract?.review?.status === STATUS.awaiting
        ? null
        : { message: "O contrato já está em atendimento." });

    if (!refused) {
      contract.review = { ...contract.review, status: STATUS.inReview };
      contract.reviewer = {
        id: state.account.userId,
        name: state.account.name,
      };
    }

    return jsonAnswer(request, response, refused);
  }

  // The contract goes back to the queue: awaiting review, with no one
  function releaseToQueue(request, code, response) {
    state.writes.push({ kind: "release", sale: code });
    const contract = state.contracts.find((item) => item.id === code);
    const refused =
      state.releaseAnswer ??
      (contract?.review?.status === STATUS.inReview
        ? null
        : { message: "O contrato não está em conferência." });

    if (!refused && state.releaseChangesStatus) {
      contract.review = { ...contract.review, status: STATUS.awaiting };
      contract.reviewer = null;
    }

    return jsonAnswer(request, response, refused);
  }

  // A message in a contract's chat, in the name of the account, with or without a file
  async function chatSend(request, raw, response) {
    if (!hasSession(request)) {
      return redirectToSignIn(response);
    }

    const type = request.headers["content-type"] ?? "";
    const form = type.startsWith("multipart/form-data")
      ? await new Response(raw, {
          headers: { "content-type": type },
        }).formData()
      : new URLSearchParams(raw.toString());
    const code = Number(form.get("key"));
    const text = form.get("body");
    const file = form.get("attachment");

    // A correction request, as the form of the review opens one for each comment
    if (form.get("kind") === String(CHAT.request)) {
      return chatRequest(request, code, form.get("payload"), response);
    }

    if (form.get("module") !== "1" || !Number.isInteger(code) || !text) {
      return send(response, 400, "text/plain", "Bad request");
    }

    state.writes.push({
      kind: "chat",
      sale: code,
      body: text,
      ...(file && {
        file: {
          name: file.name,
          type: file.type,
          content: Buffer.from(await file.arrayBuffer()).toString("latin1"),
        },
      }),
    });

    if (!state.chatAnswer) {
      const messages = state.chats.get(code) ?? [];
      const id = 900_000 + state.writes.length;
      state.chats.set(code, [
        ...messages,
        chatText(id, localNow(), {
          role: AUTHOR.admin,
          name: state.account.name,
          body: text,
        }),
      ]);
    }

    return jsonAnswer(request, response, state.chatAnswer);
  }

  // The card of a correction request in the contract's chat, tied to a comment of the review's form
  function chatRequest(request, code, payload, response) {
    let card;

    try {
      card = JSON.parse(payload);
    } catch {
      card = null;
    }

    if (!Number.isInteger(code) || !card?.field || !card.note) {
      return send(response, 400, "text/plain", "Bad request");
    }

    state.writes.push({ kind: "request", sale: code, ...card });

    if (!state.formAnswers.request) {
      state.chats.set(code, [
        ...(state.chats.get(code) ?? []),
        chatMessage(900_000 + state.writes.length, {
          kind: CHAT.request,
          role: AUTHOR.admin,
          name: state.account.name,
          at: localNow(),
          payload: card,
        }),
      ]);
    }

    return jsonAnswer(request, response, state.formAnswers.request);
  }

  // The form of a contract's review: the verdict of each tab and the comments on its fields. The
  // contract goes back to its broker only once every tab has a verdict and one of them is a refusal.
  function formOf(code) {
    if (!state.reviewForms.has(code)) {
      state.reviewForms.set(code, { verdicts: new Map(), comments: [] });
    }

    return state.reviewForms.get(code);
  }

  function canReturn(form) {
    const verdicts = [...form.verdicts.values()];

    return (
      REVIEW_TABS.every((tab) => form.verdicts.has(tab)) &&
      verdicts.includes(TAB_VERDICT.refused)
    );
  }

  function reviewState(request, body, response) {
    if (!hasSession(request)) {
      return redirectToSignIn(response);
    }

    const code = Number(JSON.parse(body).sale);
    const contract = state.contracts.find((item) => item.id === code);
    const form = formOf(code);

    return send(
      response,
      200,
      "application/json",
      JSON.stringify({
        ok: true,
        data: {
          status: contract?.review?.status ?? null,
          reviewer: contract?.reviewer?.name ?? null,
          tabs: [...form.verdicts].map(([tab, status]) => ({ tab, status })),
          comments: form.comments,
          canReturn: canReturn(form),
        },
      }),
    );
  }

  function reviewTab(request, body, response) {
    if (!hasSession(request)) {
      return redirectToSignIn(response);
    }

    const { sale, tab, verdict } = JSON.parse(body);
    state.writes.push({ kind: "verdict", sale, tab, status: verdict?.status });

    const refused =
      state.formAnswers.verdict ??
      (REVIEW_TABS.includes(tab) &&
      Object.values(TAB_VERDICT).includes(verdict?.status)
        ? null
        : { message: "Unknown tab or verdict." });

    if (!refused) {
      formOf(sale).verdicts.set(tab, verdict.status);
    }

    return jsonAnswer(request, response, refused);
  }

  // The answer has the number of the comment, which its correction request takes
  function reviewComment(request, body, response) {
    if (!hasSession(request)) {
      return redirectToSignIn(response);
    }

    const { sale, tab, field, text } = JSON.parse(body);
    state.writes.push({ kind: "comment", sale, tab, field, text });

    if (state.formAnswers.comment) {
      return jsonAnswer(request, response, state.formAnswers.comment);
    }

    const form = formOf(sale);
    const index = form.comments.length;
    form.comments.push({ index, tab, field, text });

    return send(
      response,
      200,
      "application/json",
      JSON.stringify({ ok: true, message: null, data: { index } }),
    );
  }

  // The contract goes to its broker: with pending items, and still with the reviewer's name
  function reviewReturn(request, body, response) {
    if (!hasSession(request)) {
      return redirectToSignIn(response);
    }

    const { sale, toBroker } = JSON.parse(body);
    state.writes.push({ kind: "return", sale, toBroker });
    const contract = state.contracts.find((item) => item.id === sale);
    const refused =
      state.formAnswers.return ??
      (contract?.review?.status === STATUS.inReview &&
      toBroker === true &&
      canReturn(formOf(sale))
        ? null
        : { message: "The review is not ready to go back to the broker." });

    if (!refused) {
      contract.review = { ...contract.review, status: STATUS.pending };
    }

    return jsonAnswer(request, response, refused);
  }

  // The contract is sent to the ERP: the answer is a code, 0 when it worked. Refused, like the real
  // one, for a product that only goes once its review is approved.
  function integrate(request, body, response) {
    if (!hasSession(request)) {
      return redirectToSignIn(response);
    }

    const code = Number(new URLSearchParams(body).get("id"));
    state.writes.push({ kind: "integrate", sale: code });

    const contract = state.contracts.find((item) => item.id === code);
    const approved = [STATUS.approved, STATUS.approvedWithPending].includes(
      contract?.review?.status,
    );
    const refused =
      state.integrateAnswer ??
      (state.integratesAfterReview.has(code) && !approved
        ? { message: "Integration blocked: the review must be approved first." }
        : null);

    if (!refused && state.integrationShows) {
      state.integrations.set(code, [integration(code, INTEGRATION.active)]);
    }

    // Carried out, and never answered
    if (state.dropWriteAnswer) {
      request.socket.destroy();
      return;
    }

    return send(
      response,
      200,
      "application/json",
      JSON.stringify(
        refused
          ? { code: 1, message: refused.message }
          : {
              code: 0,
              message: state.integrationExisted
                ? `The proposal was already in the ERP (no. ${9000 + code}): only its link was registered.`
                : "Sent to the ERP.",
            },
      ),
    );
  }

  // The installments and the bills of the ERP: of a proposal, by its number, and of a sale, by the
  // company, the work and the number of the sale. The bill of a proposal comes as a PDF right away, the
  // one of a sale as a code; a bill that exists is asked for by its code and bank.
  function erp(request, body, response) {
    if (!hasSession(request)) {
      return redirectToSignIn(response);
    }

    const form = new URLSearchParams(body);
    const answer = (value) =>
      send(response, 200, "application/json", JSON.stringify(value));

    if (request.url === "/erp/bill-file") {
      state.erpRequests.push("file");
      const issued = [...state.installments.values()]
        .flat()
        .some(
          (item) =>
            String(item.billCode) === form.get("bill[code]") &&
            String(item.bank) === form.get("bill[bank]"),
        );

      return answer(
        issued ? Buffer.from(state.billContent).toString("base64") : "",
      );
    }

    const number = Number(
      form.get("proposal") ??
        form.get("data[proposal]") ??
        form.get("data[sale]"),
    );
    const code = number - 9000;
    const sold = form.has("data[sale]");

    if (
      sold &&
      (form.get("data[company]") !== "3" || form.get("data[work]") !== "OBRA1")
    ) {
      return send(response, 400, "text/plain", "Bad request");
    }

    const rows = state.installments.get(code) ?? [];

    // JSON inside a JSON string, as the real one answers
    if (request.url.endsWith("-installments")) {
      state.erpRequests.push(sold ? "sale" : "proposal");
      return answer(JSON.stringify(rows));
    }

    const item = {
      number: Number(form.get("data[items][0][number]")),
      type: form.get("data[items][0][kind]"),
      general: form.get("data[items][0][general]"),
      value: form.get("data[items][0][value]"),
    };
    state.writes.push({
      kind: sold ? "sale-bill" : "proposal-bill",
      sale: code,
      item,
    });

    if (state.billAnswer) {
      return answer({ error: state.billAnswer.message });
    }

    const row = rows.find(
      ({ number: found, kind }) => found === item.number && kind === item.type,
    );
    row.billCode = 700_000 + code;
    row.bank = 341;

    return answer(
      sold
        ? { bills: [{ code: row.billCode, bank: row.bank }], error: null }
        : [{ pdf: Buffer.from(state.billContent).toString("base64") }],
    );
  }

  // The account's notices, newest first. Reading them marks nothing as read.
  function listNotifications(request, response) {
    const query = new URL(request.url, address.origin).searchParams;
    const size = Number(query.get("size"));

    if (!Number.isInteger(size) || size < 1 || size > 50) {
      return send(response, 400, "text/plain", "Bad request");
    }

    if (!hasSession(request)) {
      return redirectToSignIn(response);
    }

    state.notificationReads++;

    return send(
      response,
      200,
      "application/json",
      JSON.stringify({
        ok: true,
        data: {
          unread: state.notifications.filter((item) => !item.readAt).length,
          items: state.notifications.slice(0, size),
        },
      }),
    );
  }

  // Now as the source writes it: without offset, in its own time zone
  function localNow() {
    return new Date()
      .toLocaleString("sv-SE", { timeZone: "America/Sao_Paulo" })
      .replace(" ", "T");
  }

  // The request is dropped: the sale has no request left to sign
  function cancelSigning(request, body, response) {
    if (!hasSession(request)) {
      return redirectToSignIn(response);
    }

    const number = Number(new URLSearchParams(body).get("request"));
    state.writes.push({ kind: "cancel-signing", request: number });

    if (state.cancelAnswer) {
      return send(response, 200, "text/plain", state.cancelAnswer);
    }

    for (const proposal of state.proposals) {
      for (const item of proposal.signing.requests) {
        if (item.number === number) {
          item.state = REQUEST.dropped;
        }
      }
    }

    if (state.dropWriteAnswer) {
      request.socket.destroy();
      return;
    }

    return send(response, 200, "text/html", "");
  }

  // The sale with its documents and its signature requests, as JSON inside a JSON string like the real
  // one, and the attendant's record with its password hash around them
  function sale(request, response) {
    if (!hasSession(request)) {
      return redirectToSignIn(response);
    }

    const code = Number(request.url.slice("/sales/".length));
    state.signingReads.push(`sale ${code}`);
    const proposal = state.proposals.find((item) => item.id === code);

    return send(
      response,
      200,
      "application/json",
      JSON.stringify(
        JSON.stringify([
          {
            id: code,
            attendant: proposal?.attendant ?? null,
            documents: state.documents.get(code) ?? [
              { id: 7000 + code, name: "Contrato", digitalSignature: true },
              { id: 8000 + code, name: "Ficha", digitalSignature: false },
            ],
            signing: {
              requests: (proposal?.signing.requests ?? []).map((item) => ({
                ...item,
                document: 7000 + code,
              })),
            },
          },
        ]),
      ),
    );
  }

  // The window that lists who signs, with each one's name and e-mail
  function signingPage(request, body, response) {
    if (!hasSession(request)) {
      return redirectToSignIn(response);
    }

    const form = new URLSearchParams(body);
    const code = Number(form.get("sale"));
    state.signingReads.push(`signers ${code} ${form.get("document")}`);
    const rows = (
      state.signers.get(code) ?? [
        { order: 1, checked: true, email: "corretor@example.com" },
        { order: 2, checked: true, email: "comprador@example.com" },
        { order: 3, checked: false, email: "testemunha@example.com" },
      ]
    )
      .map(
        ({ order, checked, email }) => `
          <tr class="linha_${order}">
            <td><input type="checkbox" data-order="${order}"${checked ? " checked" : ""}></td>
            <td>Signatário ${order} da Silva</td>
            <td><input type="text" class="email_${order}" value="${email}"></td>
          </tr>`,
      )
      .join("");

    return send(
      response,
      200,
      "text/html; charset=utf-8",
      `<table class="signers-form-table">${rows}</table>`,
    );
  }

  // The request to sign: the contract gets an open request, waiting for everyone
  function startSigning(request, body, response) {
    if (!hasSession(request)) {
      return redirectToSignIn(response);
    }

    const form = new URLSearchParams(body);
    const code = Number(form.get("sale"));
    state.writes.push({
      kind: "start-signing",
      sale: code,
      document: Number(form.get("document")),
      signers: form.getAll("signers[]").map(Number),
    });

    if (state.startAnswer) {
      return send(response, 200, "text/plain", state.startAnswer);
    }

    const number = 9000 + code;
    const contract = state.contracts.find((item) => item.id === code);
    let proposal = state.proposals.find((item) => item.id === code);

    if (!proposal) {
      proposal = sourceProposal(code, [], {
        city: contract?.city.id ?? CITY.id,
      });
      state.proposals.push(proposal);
    }

    proposal.signing.requests.push({
      number,
      state: REQUEST.open,
      vault: "vault-id",
    });
    state.signatures.set(
      number,
      signersOf({ broker: SIGNATURE.waiting, buyer: SIGNATURE.waiting }),
    );

    if (state.dropWriteAnswer) {
      request.socket.destroy();
      return;
    }

    return state.startAnswerAsJson
      ? send(response, 200, "application/json", JSON.stringify("OK"))
      : send(response, 200, "text/plain", "OK");
  }

  function send(response, status, contentType, text) {
    response.writeHead(status, { "content-type": contentType });
    response.end(text);
  }

  server.listen(Number(address.port), address.hostname);
  await once(server, "listening");

  return {
    state,
    reset,
    setContracts(contracts) {
      state.contracts = contracts;
    },
    setProposals(proposals) {
      state.proposals = proposals;
    },
    setSignatures(number, rows) {
      state.signatures.set(number, rows);
    },
    failDetail(number, status = 500) {
      state.failingDetails.set(number, status);
    },
    setChat(code, messages) {
      state.chats.set(code, messages);
    },
    failChat(code, status = 500) {
      state.failingChats.set(code, status);
    },
    setPeople(people) {
      state.people = people;
    },
    failPerson(document, status = 500) {
      state.failingPeople.set(document, status);
    },
    setDocuments(code, documents) {
      state.documents.set(code, documents);
    },
    setSigners(code, rows) {
      state.signers.set(code, rows);
    },
    // Who may receive a contract, of any city or only of the one with that code
    setAttendants(rows, { city = null } = {}) {
      if (city === null) {
        state.attendants = rows;
      } else {
        state.cityAttendants.set(city, rows);
      }
    },
    // { general: 5, own: { 501: 2 }, teams: { 501: ["Team Alfa"] } }
    setReviewLimits({ general = null, own = {}, teams = {} }) {
      state.reviewLimits = { general, own, teams };
    },
    // The integrations of a contract with the ERP: [] for one that was never sent
    setIntegrations(code, rows) {
      state.integrations.set(code, rows);
    },
    // The installments of a contract in the ERP
    setInstallments(code, rows) {
      state.installments.set(code, rows);
    },
    // A new notice of the account, on top of the others
    addNotification(row) {
      state.notifications = [row, ...state.notifications];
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
  CITY,
  STATUS,
  REQUEST,
  SIGNATURE,
  CHAT,
  SEND_BACK,
  TAB_VERDICT,
  AUTHOR,
  REQUEST_STATE,
  INTEGRATION,
  NOTICE,
  notice,
  integration,
  installment,
  PERSON,
  PHONE,
  LINKED,
  FILE,
  sourcePerson,
  chatText,
  correctionRequest,
  requestStatusChange,
  robotState,
  robotRequest,
  sourceContract,
  approvedToday,
  sourceProposal,
  signers,
  signersOf,
  attendant,
  start,
};

export default fakeSource;
