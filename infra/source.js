import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import * as cheerio from "cheerio";
import { z } from "zod";
import { ServiceError, SourceError } from "#infra/errors.js";

// Read-only client for the external system that holds the contracts. This repository is public, so the
// address and the account come from the environment (.env.local on the developer's machine) and the
// details of the queries (paths, parameters and field names) come from a profile file outside git.
// The client knows five calls, sign in, the contract list, the list of signature requests, the detail of
// one request and the chat history of one contract, and refuses any other path. Both lists can also be
// searched by a contract's code, to read that one again on its own. Both lists are read city by city,
// for the cities of SOURCE_CITIES.

const REQUEST_TIMEOUT_MS = 60_000;
const NETWORK_ATTEMPTS = 3;
const RETRY_DELAY_MS = 1_000;
const SESSION_LOST = Symbol("session lost");
const SESSION_STATUSES = [301, 302, 303, 401, 403];
// A runaway list (a total that keeps growing) stops here
const MAX_SIGNATURE_PAGES = 500;
// The pause between two consultations one by one (a signature detail, a chat), so a long run does not
// weigh on the system: SOURCE_PAUSE_MS changes it
const DEFAULT_PAUSE_MS = 500;
// A correction request's description past this length is cut: a request says what to fix in a line or two
const DESCRIPTION_MAX_LENGTH = 300;

const REQUIRED_SETTINGS = [
  "SOURCE_URL",
  "SOURCE_LOGIN",
  "SOURCE_PASSWORD",
  "SOURCE_PROFILE",
  "SOURCE_CITIES",
];
// "10,20:7+8": the cities' codes, and after ":" the codes of the only developments read from that city
const CITY_ENTRY = /^([\w-]+)(?::([\w-]+(?:\+[\w-]+)*))?$/;
// "10:2026-12-01,20:2026-11-24" (SOURCE_LAUNCH_DATES, optional): the day each city's launch began, where
// the reports start. A setting apart from SOURCE_CITIES, so a worker that does not know it reads as before.
const LAUNCH_ENTRY = /^([\w-]+):(\d{4}-\d{2}-\d{2})$/;

const fieldPath = z.string().min(1);
const bodyFormat = z.enum(["form", "json"]).default("form");
const selector = z.string().min(1);
const pattern = z
  .string()
  .min(1)
  .refine((value) => {
    try {
      new RegExp(value);
      return true;
    } catch {
      return false;
    }
  }, "Expressão regular inválida");

const profileSchema = z.object({
  // Time zone of the dates the system sends without an offset
  timeZone: z.string().min(1),
  headers: z.record(z.string(), z.string()).default({}),
  signIn: z.object({
    path: z.string().startsWith("/"),
    userField: z.string().min(1),
    passwordField: z.string().min(1),
    passwordDigest: z.enum(["md5", "none"]),
    sessionCookie: z.string().min(1),
    // What the system answers when it refuses the account
    rejectedBody: z.string(),
  }),
  contractList: z.object({
    path: z.string().startsWith("/"),
    // Request body: "{city}", "{page}", "{pageSize}" and "{search}" are filled in for each page
    body: z.record(z.string(), z.unknown()),
    pageSize: z.number().int().positive(),
    success: fieldPath,
    items: fieldPath,
    totalPages: fieldPath,
    totalRecords: fieldPath,
    fields: z.object({
      code: fieldPath,
      development: fieldPath,
      identifier: fieldPath,
      clientName: fieldPath,
      seller: fieldPath,
      broker: fieldPath,
      reviewer: fieldPath,
      sentAt: fieldPath,
      status: fieldPath,
      // The city's name and the development's code, to keep only the developments of SOURCE_CITIES
      cityName: fieldPath,
      developmentCode: fieldPath,
    }),
    // The system's status code ("none" when the contract has no review yet) to the app's status
    statuses: z.record(z.string(), z.string()),
  }),
  // The contracts with their signature requests, a page at a time: "{city}", "{start}" (rows to skip)
  // and "{pageSize}" are filled in for each page
  signatureList: z
    .object({
      path: z.string().startsWith("/"),
      body: z.record(z.string(), z.unknown()),
      bodyFormat,
      pageSize: z.number().int().positive(),
      items: fieldPath,
      totalRecords: fieldPath,
      fields: z.object({ code: fieldPath, requests: fieldPath }),
      requestFields: z.object({ code: fieldPath, status: fieldPath }),
      // The system's label of a request to the app's
      requestStatuses: z.record(
        z.string(),
        z.enum(["open", "finished", "cancelled"]),
      ),
    })
    .optional(),
  // One request, signer by signer: "{request}" is filled in with the request's code. The answer is a
  // page, read with CSS selectors.
  signatureDetail: z
    .object({
      path: z.string().startsWith("/"),
      body: z.record(z.string(), z.unknown()),
      bodyFormat,
      // An element only the detail has: without it the answer is the sign-in page
      page: selector,
      // Each signer, and inside it the signer's group and the status of the signature
      signers: selector,
      group: selector,
      status: selector,
      // The group's text, in capitals and without accents, to the signer's side; the first match wins
      roles: z
        .array(
          z.object({
            role: z.enum(["broker", "buyer", "company"]),
            pattern,
          }),
        )
        .min(1),
      // The status text, in capitals and without accents, to the app's
      statuses: z.record(
        z.string(),
        z.enum(["signed", "waiting", "not_found"]),
      ),
    })
    .optional(),
  // The chat history of one contract, read without marking anything as read: "{contract}" is filled in
  // with the contract's code. Only the correction requests, their status changes and the automatic
  // reviewer's state messages leave the answer, with who sent each message and when; the text of the
  // conversation stays behind.
  chatHistory: z
    .object({
      path: z.string().startsWith("/"),
      query: z.record(z.string(), z.string()),
      success: fieldPath,
      items: fieldPath,
      fields: z.object({
        code: fieldPath,
        type: fieldPath,
        senderProfile: fieldPath,
        senderName: fieldPath,
        sentAt: fieldPath,
        text: fieldPath,
        // An object, or a JSON text with one
        data: fieldPath,
      }),
      // The system's message type to the app's
      types: z.record(
        z.string(),
        z.enum(["text", "request", "request_status"]),
      ),
      // The sender's profile code to the app's
      senders: z.record(z.string(), z.enum(["reviewer", "admin", "broker"])),
      // The sender's name of the automatic reviewer, which writes a whole round of requests at once
      automaticSender: pattern,
      // Of a correction request the field leaves, and the description the reviewer wrote, without
      // e-mails and numbers (see maskPersonalData)
      request: z.object({
        field: fieldPath,
        description: fieldPath.optional(),
      }),
      requestStatus: z.object({ request: fieldPath, status: fieldPath }),
      requestStatuses: z.record(
        z.string(),
        z.enum(["open", "in_progress", "resolved", "cancelled"]),
      ),
      // The automatic reviewer writes its state as lists under fixed headers. Each line is compared in
      // capitals and without accents: a header starts a list, an item line adds to it, any other line
      // ends it. Of the signature list only the signer's role is kept, never the name.
      automaticState: z.object({
        sections: z
          .array(
            z.object({
              kind: z.enum(["missing", "fix", "signature"]),
              header: pattern,
            }),
          )
          .min(1),
        // One group: the item's text
        item: pattern,
        // The message says nothing is missing
        clear: pattern,
        signers: z.array(
          z.object({ role: z.enum(["broker", "buyer"]), pattern }),
        ),
      }),
    })
    .optional(),
});

const pageSchema = z.object({
  items: z.array(z.unknown()),
  totalPages: z.number().int().nonnegative(),
  totalRecords: z.number().int().nonnegative(),
});

// Text comes with runs of spaces inside, as in "QD 032      LT 008": they become one space, as on the
// system's own screen, so the identifier matches what people read and type
const text = z.string().transform((value) => value.replace(/\s+/g, " ").trim());
const requiredText = text.pipe(z.string().min(1));
const optionalName = text.nullable().transform((name) => name || null);

const chatSchema = z.array(
  z.object({
    code: z.number().int().positive(),
    type: z.union([z.number().int(), z.string()]),
    senderProfile: z.union([z.number().int(), z.string()]).nullable(),
    senderName: z.string().nullable(),
    sentAt: z.string().min(1),
    text: z.string().nullable(),
    data: z.unknown(),
  }),
);

const signaturePageSchema = z.object({
  items: z.array(z.unknown()),
  totalRecords: z.number().int().nonnegative(),
});

// Of each contract in the list of signature requests only the codes and statuses leave the answer: the
// rest, with the attendant's and the client's personal data, is dropped here
const signatureRequestsSchema = z.object({
  code: z.number().int().positive(),
  requests: z
    .array(
      z.object({
        code: z.number().int().positive(),
        status: text,
      }),
    )
    .nullable()
    .transform((requests) => requests ?? []),
});

// Only these fields leave the answer: everything else, personal data included, is dropped here
const contractSchema = z.object({
  code: z.number().int().positive(),
  cityName: requiredText,
  developmentCode: z.union([z.number().int(), requiredText]).transform(String),
  development: requiredText,
  identifier: requiredText,
  clientName: requiredText,
  seller: requiredText,
  broker: optionalName,
  reviewer: optionalName,
  sentAt: z.iso.datetime({ local: true }),
  sourceStatus: z.number().int().nullable(),
});

async function loadConfiguration() {
  const missingSettings = REQUIRED_SETTINGS.filter(
    (name) => !process.env[name],
  );

  if (missingSettings.length > 0) {
    throw new SourceError({
      message: "O acesso ao sistema de origem não está configurado.",
      action: `Preencha ${missingSettings.join(", ")} no .env.local e reinicie o worker.`,
    });
  }

  const url = new URL(process.env.SOURCE_URL);

  if (process.env.NODE_ENV === "production" && url.protocol !== "https:") {
    throw new SourceError({
      message: "O endereço do sistema de origem precisa usar HTTPS.",
      action: "Corrija SOURCE_URL.",
    });
  }

  let profile;

  try {
    const file = await readFile(resolve(process.env.SOURCE_PROFILE), "utf8");
    profile = profileSchema.parse(JSON.parse(file));
  } catch (error) {
    throw new SourceError({
      cause: error,
      message: "O perfil do sistema de origem está ausente ou incompleto.",
      action: "Confira o arquivo apontado por SOURCE_PROFILE.",
    });
  }

  return {
    url,
    login: process.env.SOURCE_LOGIN,
    password: process.env.SOURCE_PASSWORD,
    cities: withLaunchDates(
      parseCities(process.env.SOURCE_CITIES),
      process.env.SOURCE_LAUNCH_DATES,
    ),
    profile,
  };
}

// Each city once, in the order of the setting: { code, developments }, with no developments meaning all
function parseCities(setting) {
  const entries = setting
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  const cities = entries.map((entry) => CITY_ENTRY.exec(entry));
  const codes = cities.map((city) => city?.[1]);

  if (
    cities.length === 0 ||
    cities.includes(null) ||
    new Set(codes).size !== codes.length
  ) {
    throw new SourceError({
      message: "SOURCE_CITIES está num formato que o Terene não entende.",
      action:
        'Use os códigos das cidades separados por vírgula, cada cidade uma vez. Para ler só alguns empreendimentos de uma cidade, ponha os códigos deles depois de ":", separados por "+": 10,20:7+8.',
    });
  }

  return cities.map(([, code, developments]) => ({
    code,
    developments: developments?.split("+") ?? [],
  }));
}

// Each city with its launch date: { code, developments, launchDate }, launchDate null when the setting
// has none for it
function withLaunchDates(cities, setting = "") {
  const dates = new Map();

  for (const entry of setting.split(",").map((item) => item.trim())) {
    if (!entry) {
      continue;
    }

    const [, code, date] = LAUNCH_ENTRY.exec(entry) ?? [];

    if (
      !code ||
      !isCalendarDay(date) ||
      dates.has(code) ||
      !cities.some((city) => city.code === code)
    ) {
      throw new SourceError({
        message:
          "SOURCE_LAUNCH_DATES está num formato que o Terene não entende.",
        action:
          'Para cada cidade de SOURCE_CITIES que tem lançamento, ponha o código, ":" e a data do lançamento, separados por vírgula: 10:2026-12-01,20:2026-11-24.',
      });
    }

    dates.set(code, date);
  }

  return cities.map((city) => ({
    ...city,
    launchDate: dates.get(city.code) ?? null,
  }));
}

// "2026-12-01" is a day of the calendar; "2026-02-30" is not
function isCalendarDay(date) {
  const time = Date.parse(date);

  return (
    !Number.isNaN(time) && new Date(time).toISOString().slice(0, 10) === date
  );
}

// Signs in and returns a session that reads the contract list of one city per call, one pass each time
async function connect() {
  const { url, login, password, cities, profile } = await loadConfiguration();
  const cookies = new Map();
  const allowedPaths = new Set(
    [
      profile.signIn.path,
      profile.contractList.path,
      profile.signatureList?.path,
      profile.signatureDetail?.path,
      profile.chatHistory?.path,
    ].filter(Boolean),
  );
  // Two calls that find the session gone at the same time sign in once
  let renewing = null;

  async function call(path, { method = "POST", query, headers, body }) {
    if (!allowedPaths.has(path)) {
      throw new SourceError({
        message: "Consulta fora da lista permitida.",
        action:
          "O Terene só lê a lista de contratos, o andamento das assinaturas e o chat dos contratos.",
      });
    }

    for (let attempt = 1; ; attempt++) {
      try {
        const target = new URL(path, url);

        if (query) {
          target.search = new URLSearchParams(query).toString();
        }

        const response = await fetch(target, {
          method,
          redirect: "manual",
          headers: {
            ...profile.headers,
            ...headers,
            ...(cookies.size > 0 ? { cookie: cookieHeader() } : {}),
          },
          body,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        rememberCookies(response);

        return { status: response.status, text: await response.text() };
      } catch (error) {
        if (!isNetworkFailure(error)) {
          throw error;
        }

        if (attempt === NETWORK_ATTEMPTS) {
          throw new ServiceError({
            cause: error,
            message: "O sistema de origem não respondeu.",
          });
        }

        await sleep(RETRY_DELAY_MS * attempt);
      }
    }
  }

  function rememberCookies(response) {
    for (const header of response.headers.getSetCookie()) {
      const [pair] = header.split(";");
      const separator = pair.indexOf("=");
      cookies.set(
        pair.slice(0, separator).trim(),
        pair.slice(separator + 1).trim(),
      );
    }
  }

  function cookieHeader() {
    return [...cookies].map(([name, value]) => `${name}=${value}`).join("; ");
  }

  function renewSession() {
    renewing ??= signIn().finally(() => {
      renewing = null;
    });

    return renewing;
  }

  async function signIn() {
    const { signIn: settings } = profile;
    cookies.clear();

    // The answer describes the account, with personal data: only its status and cookies are used
    const answer = await call(settings.path, {
      headers: {
        "content-type": "application/x-www-form-urlencoded; charset=UTF-8",
      },
      body: new URLSearchParams({
        [settings.userField]: login,
        [settings.passwordField]: digestPassword(
          password,
          settings.passwordDigest,
        ),
      }).toString(),
    });

    const accepted =
      answer.status === 200 &&
      cookies.has(settings.sessionCookie) &&
      answer.text.trim() !== settings.rejectedBody;

    if (!accepted) {
      throw new SourceError({
        message: "O sistema de origem recusou o login do robô.",
        action:
          "Confira SOURCE_LOGIN e SOURCE_PASSWORD no .env.local: a senha pode ter mudado.",
      });
    }
  }

  // "{search}" in the body is empty on a full read, and a contract's code when only that one is wanted
  async function fetchPage(page, { city, search = "" }) {
    const { contractList } = profile;
    const answer = await call(contractList.path, {
      headers: { "content-type": "application/json" },
      body: JSON.stringify(
        fillTemplate(contractList.body, {
          city,
          page,
          pageSize: contractList.pageSize,
          search,
        }),
      ),
    });

    if (SESSION_STATUSES.includes(answer.status)) {
      return SESSION_LOST;
    }

    if (answer.status !== 200) {
      throw new SourceError({
        message: `O sistema de origem recusou a consulta da lista (HTTP ${answer.status}).`,
      });
    }

    let body;

    try {
      body = JSON.parse(answer.text);
    } catch {
      // A page instead of data is the sign-in page of an expired session
      return SESSION_LOST;
    }

    if (get(body, contractList.success) !== true) {
      throw new SourceError({
        message: "O sistema de origem recusou a consulta da lista.",
      });
    }

    const parsed = pageSchema.safeParse({
      items: get(body, contractList.items),
      totalPages: get(body, contractList.totalPages),
      totalRecords: get(body, contractList.totalRecords),
    });

    if (!parsed.success) {
      throw unexpectedFormat(parsed.error);
    }

    return parsed.data;
  }

  function toContract(item, cityCode) {
    const { fields, statuses } = profile.contractList;
    const parsed = contractSchema.safeParse({
      code: get(item, fields.code),
      cityName: get(item, fields.cityName),
      developmentCode: get(item, fields.developmentCode),
      development: get(item, fields.development),
      identifier: get(item, fields.identifier),
      clientName: get(item, fields.clientName),
      seller: get(item, fields.seller),
      broker: get(item, fields.broker) ?? null,
      reviewer: get(item, fields.reviewer) ?? null,
      sentAt: get(item, fields.sentAt),
      sourceStatus: get(item, fields.status) ?? null,
    });

    if (!parsed.success) {
      throw unexpectedFormat(parsed.error);
    }

    const contract = parsed.data;
    const statusKey =
      contract.sourceStatus === null ? "none" : String(contract.sourceStatus);

    return { ...contract, cityCode, status: statuses[statusKey] ?? "unknown" };
  }

  // One pass over every page of one city of SOURCE_CITIES. The list can change while it is read, so a
  // pass is complete only when every page reported the same total and no contract came twice. The
  // contracts of the developments left out of the setting are read, to tell whether the pass is
  // complete, and then dropped.
  async function readContracts(city) {
    const contracts = [];
    const reportedTotals = new Set();
    let totalPages = 1;

    for (let page = 1; page <= totalPages; page++) {
      let result = await fetchPage(page, { city: city.code });

      if (result === SESSION_LOST) {
        await signIn();
        result = await fetchPage(page, { city: city.code });
      }

      if (result === SESSION_LOST) {
        throw new SourceError({
          message: "O sistema de origem não manteve a sessão do robô.",
        });
      }

      totalPages = result.totalPages;
      reportedTotals.add(result.totalRecords);
      contracts.push(
        ...result.items.map((item) => toContract(item, city.code)),
      );
    }

    const codes = new Set(contracts.map((contract) => contract.code));
    const complete =
      codes.size === contracts.length &&
      reportedTotals.size === 1 &&
      reportedTotals.has(contracts.length);
    const kept =
      city.developments.length > 0
        ? contracts.filter((contract) =>
            city.developments.includes(contract.developmentCode),
          )
        : contracts;

    return {
      contracts: kept.sort((first, second) => first.code - second.code),
      // As the list writes it, even when every contract of the city is left out
      cityName: contracts[0]?.cityName ?? null,
      complete,
      duplicates: contracts.length - codes.size,
      leftOut: contracts.length - kept.length,
      reportedTotals: [...reportedTotals],
    };
  }

  // One contract, searched by its code in the list of its city: null when the list does not have it
  async function findContract(code, cityCode) {
    requireSearch(profile.contractList.body, "contractList");
    const search = { city: cityCode, search: String(code) };
    let result = await fetchPage(1, search);

    if (result === SESSION_LOST) {
      await renewSession();
      result = await fetchPage(1, search);
    }

    if (result === SESSION_LOST) {
      throw new SourceError({
        message: "O sistema de origem não manteve a sessão do robô.",
      });
    }

    return (
      result.items
        .map((item) => toContract(item, cityCode))
        .find((contract) => Number(contract.code) === Number(code)) ?? null
    );
  }

  function signatureSettings(section) {
    const settings = profile[section];

    if (!settings) {
      throw new SourceError({
        message:
          "O perfil do sistema de origem não tem as consultas de assinatura.",
        action:
          "Acrescente signatureList e signatureDetail ao perfil apontado por SOURCE_PROFILE.",
      });
    }

    return settings;
  }

  async function fetchSignaturePage(start, { city, search = "" }) {
    const settings = signatureSettings("signatureList");
    const answer = await call(
      settings.path,
      encodeBody(
        settings.bodyFormat,
        fillTemplate(settings.body, {
          city,
          start,
          pageSize: settings.pageSize,
          search,
        }),
      ),
    );

    if (SESSION_STATUSES.includes(answer.status)) {
      return SESSION_LOST;
    }

    if (answer.status !== 200) {
      throw new SourceError({
        message: `O sistema de origem recusou a consulta dos pedidos de assinatura (HTTP ${answer.status}).`,
      });
    }

    let body;

    try {
      body = JSON.parse(answer.text);
    } catch {
      return SESSION_LOST;
    }

    const parsed = signaturePageSchema.safeParse({
      items: get(body, settings.items),
      totalRecords: get(body, settings.totalRecords),
    });

    if (!parsed.success) {
      throw unexpectedFormat(parsed.error);
    }

    return parsed.data;
  }

  function toSignatureRequests(item) {
    const { fields, requestFields, requestStatuses } =
      signatureSettings("signatureList");
    const requests = get(item, fields.requests);
    const parsed = signatureRequestsSchema.safeParse({
      code: get(item, fields.code),
      requests: Array.isArray(requests)
        ? requests.map((request) => ({
            code: get(request, requestFields.code),
            status: get(request, requestFields.status),
          }))
        : (requests ?? null),
    });

    if (!parsed.success) {
      throw unexpectedFormat(parsed.error);
    }

    const statuses = new Map(
      Object.entries(requestStatuses).map(([label, status]) => [
        labelKey(label),
        status,
      ]),
    );

    return {
      code: parsed.data.code,
      requests: parsed.data.requests.map((request) => ({
        code: request.code,
        status: statuses.get(labelKey(request.status)) ?? "unknown",
      })),
    };
  }

  // The signature requests of one contract, searched by its code in the list of its city: null when the
  // list does not have it
  async function findSignatureRequests(code, cityCode) {
    requireSearch(signatureSettings("signatureList").body, "signatureList");
    const search = { city: cityCode, search: String(code) };
    let result = await fetchSignaturePage(0, search);

    if (result === SESSION_LOST) {
      await renewSession();
      result = await fetchSignaturePage(0, search);
    }

    if (result === SESSION_LOST) {
      throw new SourceError({
        message: "O sistema de origem não manteve a sessão do robô.",
      });
    }

    return (
      result.items
        .map(toSignatureRequests)
        .find((contract) => Number(contract.code) === Number(code))?.requests ??
      null
    );
  }

  // One pass over the list of signature requests of every city of SOURCE_CITIES. Like the contract
  // list, it can change while it is read: the pass says whether, in every city, every page reported the
  // same total and no contract came twice. The sweep looks up only the contracts the reading saved, so
  // the other developments of a city are not left out here.
  async function readSignatureRequests() {
    const contracts = new Map();
    let complete = true;

    for (const city of cities) {
      const read = await readSignatureRequestsOf(city.code);

      for (const [code, requests] of read.contracts) {
        contracts.set(code, requests);
      }

      complete &&= read.complete;
    }

    return { contracts, complete };
  }

  async function readSignatureRequestsOf(cityCode) {
    const contracts = new Map();
    const reportedTotals = new Set();
    let repeated = 0;
    let start = 0;

    for (let page = 1; page <= MAX_SIGNATURE_PAGES; page++) {
      let result = await fetchSignaturePage(start, { city: cityCode });

      if (result === SESSION_LOST) {
        await renewSession();
        result = await fetchSignaturePage(start, { city: cityCode });
      }

      if (result === SESSION_LOST) {
        throw new SourceError({
          message: "O sistema de origem não manteve a sessão do robô.",
        });
      }

      reportedTotals.add(result.totalRecords);

      for (const item of result.items) {
        const contract = toSignatureRequests(item);

        if (contracts.has(contract.code)) {
          repeated++;
        }

        contracts.set(contract.code, contract.requests);
      }

      start += result.items.length;

      if (result.items.length === 0 || start >= result.totalRecords) {
        break;
      }
    }

    return {
      contracts,
      complete:
        repeated === 0 &&
        reportedTotals.size === 1 &&
        reportedTotals.has(contracts.size),
    };
  }

  async function fetchSignatureDetail(requestCode) {
    const settings = signatureSettings("signatureDetail");
    const answer = await call(
      settings.path,
      encodeBody(
        settings.bodyFormat,
        fillTemplate(settings.body, { request: requestCode }),
      ),
    );

    if (SESSION_STATUSES.includes(answer.status)) {
      return SESSION_LOST;
    }

    if (answer.status !== 200) {
      throw new SourceError({
        message: `O sistema de origem recusou a consulta do pedido de assinatura (HTTP ${answer.status}).`,
      });
    }

    const $ = cheerio.load(answer.text);

    if ($(settings.page).length === 0) {
      return SESSION_LOST;
    }

    const roles = settings.roles.map(({ role, pattern: source }) => ({
      role,
      pattern: new RegExp(source),
    }));
    const statuses = new Map(
      Object.entries(settings.statuses).map(([label, status]) => [
        labelKey(label),
        status,
      ]),
    );

    // Only each signer's side and status leave the page: names, e-mails and phones stay behind
    return $(settings.signers)
      .toArray()
      .map((row) => {
        const group = labelKey($(row).find(settings.group).first().text());
        const status = labelKey($(row).find(settings.status).first().text());

        return {
          role:
            roles.find(({ pattern }) => pattern.test(group))?.role ?? "other",
          status: statuses.get(status) ?? "unknown",
        };
      });
  }

  // Who signed one request, signer by signer
  async function readSignatureDetail(requestCode) {
    let signers = await fetchSignatureDetail(requestCode);

    if (signers === SESSION_LOST) {
      await renewSession();
      signers = await fetchSignatureDetail(requestCode);
    }

    if (signers === SESSION_LOST) {
      throw new SourceError({
        message:
          "O detalhe do pedido de assinatura não veio, nem depois de entrar de novo no sistema de origem.",
        action:
          "As consultas podem ter mudado: confira o perfil apontado por SOURCE_PROFILE.",
      });
    }

    if (signers.length === 0) {
      throw new SourceError({
        message: "O pedido de assinatura veio sem nenhum signatário.",
        action:
          "Se acontecer com todos os pedidos, confira os seletores do perfil apontado por SOURCE_PROFILE.",
      });
    }

    return signers;
  }

  async function fetchChat(contractCode) {
    const settings = profile.chatHistory;
    const answer = await call(settings.path, {
      method: "GET",
      query: fillTemplate(settings.query, { contract: contractCode }),
    });

    if (SESSION_STATUSES.includes(answer.status)) {
      return SESSION_LOST;
    }

    if (answer.status !== 200) {
      throw new SourceError({
        message: `O sistema de origem recusou a consulta do chat (HTTP ${answer.status}).`,
      });
    }

    let body;

    try {
      body = JSON.parse(answer.text);
    } catch {
      return SESSION_LOST;
    }

    if (get(body, settings.success) !== true) {
      throw new SourceError({
        message: "O sistema de origem recusou a consulta do chat.",
      });
    }

    const items = get(body, settings.items) ?? [];
    const parsed = chatSchema.safeParse(
      Array.isArray(items)
        ? items.map((item) => ({
            code: get(item, settings.fields.code),
            type: get(item, settings.fields.type),
            senderProfile: get(item, settings.fields.senderProfile) ?? null,
            senderName: get(item, settings.fields.senderName) ?? null,
            sentAt: get(item, settings.fields.sentAt),
            text: get(item, settings.fields.text) ?? null,
            data: get(item, settings.fields.data),
          }))
        : items,
    );

    if (!parsed.success) {
      throw unexpectedFormat(parsed.error);
    }

    return parsed.data.map((message) => toChatMessage(message, settings));
  }

  // Only what a pendência needs leaves each message: its type, the sender's role, whether it is the
  // automatic reviewer, when it was sent; for requests the field and the description; for the automatic
  // reviewer's state messages the lists of what is missing. Descriptions and lists go through
  // maskPersonalData. The conversation's text and the signers' names never leave.
  function toChatMessage(message, settings) {
    const type = settings.types[String(message.type)] ?? "other";
    const data = parseData(message.data);
    const automatic = new RegExp(settings.automaticSender, "i").test(
      message.senderName ?? "",
    );
    const base = {
      code: message.code,
      type,
      from: automatic
        ? "automatic"
        : (settings.senders[String(message.senderProfile)] ?? "other"),
      sentAt: toInstant(message.sentAt, profile.timeZone),
    };

    if (type === "request" && data) {
      return {
        ...base,
        request: {
          field: cleanText(get(data, settings.request.field)) || null,
          description: settings.request.description
            ? describeRequest(get(data, settings.request.description))
            : null,
        },
      };
    }

    if (type === "text" && automatic) {
      const state = readAutomaticState(message.text, settings.automaticState);
      return state ? { ...base, state } : base;
    }

    if (type === "request_status" && data) {
      return {
        ...base,
        statusChange: {
          request: Number(get(data, settings.requestStatus.request)) || null,
          status:
            settings.requestStatuses[
              String(get(data, settings.requestStatus.status))
            ] ?? "unknown",
        },
      };
    }

    return base;
  }

  // The chat of one contract, oldest message first
  async function readChat(contractCode) {
    if (!profile.chatHistory) {
      throw new SourceError({
        message: "O perfil do sistema de origem não tem a consulta do chat.",
        action: "Acrescente chatHistory ao perfil apontado por SOURCE_PROFILE.",
      });
    }

    let messages = await fetchChat(contractCode);

    if (messages === SESSION_LOST) {
      await renewSession();
      messages = await fetchChat(contractCode);
    }

    if (messages === SESSION_LOST) {
      throw new SourceError({
        message: "O sistema de origem não manteve a sessão do robô.",
      });
    }

    return messages.sort(
      (first, second) =>
        Date.parse(first.sentAt) - Date.parse(second.sentAt) ||
        first.code - second.code,
    );
  }

  await signIn();

  return {
    cities,
    timeZone: profile.timeZone,
    pauseMs: readPause(),
    readsChat: Boolean(profile.chatHistory),
    readContracts,
    findContract,
    readSignatureRequests,
    findSignatureRequests,
    readSignatureDetail,
    readChat,
  };
}

// "Missing:" then "1 - Proof of address;" lines, as the automatic reviewer writes its state. Null when
// the message is not a state message (a greeting, "I started the review").
function readAutomaticState(text, settings) {
  const lines = String(text ?? "")
    .split(/\r?\n|<br\s*\/?>/i)
    .map(cleanText)
    .filter(Boolean);
  const item = new RegExp(settings.item, "i");
  const items = [];
  let section = null;
  let listed = false;

  for (const line of lines) {
    const key = labelKey(line);
    const header = settings.sections.find(({ header: headerPattern }) =>
      new RegExp(headerPattern, "i").test(key),
    );

    if (header) {
      section = header.kind;
      listed = true;
      continue;
    }

    const match = section && item.exec(line);

    if (!match) {
      section = null;
      continue;
    }

    if (section === "signature") {
      const signer = settings.signers.find(({ pattern: rolePattern }) =>
        new RegExp(rolePattern, "i").test(labelKey(match[1])),
      );
      items.push({ kind: "signature", role: signer?.role ?? "other" });
    } else {
      const itemText = maskPersonalData(cleanText(match[1]));

      if (itemText) {
        items.push({ kind: section, text: itemText });
      }
    }
  }

  const clear = new RegExp(settings.clear, "i").test(labelKey(text));

  return listed || clear ? { clear, items } : null;
}

function requireSearch(body, section) {
  if (!Object.values(body).includes("{search}")) {
    throw new SourceError({
      message: `O perfil do sistema de origem não tem busca em ${section}.`,
      action:
        'Ponha "{search}" no campo de busca do corpo dessa consulta, no perfil apontado por SOURCE_PROFILE.',
    });
  }
}

function readPause() {
  const value = Number(process.env.SOURCE_PAUSE_MS);
  return process.env.SOURCE_PAUSE_MS !== undefined &&
    Number.isFinite(value) &&
    value >= 0
    ? value
    : DEFAULT_PAUSE_MS;
}

function parseData(value) {
  if (value && typeof value === "object") {
    return value;
  }

  if (typeof value === "string" && /^\s*[[{]/.test(value)) {
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }

  return null;
}

function cleanText(value) {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

// What the reviewer asked for in a correction request, without e-mails and numbers, cut when long
function describeRequest(value) {
  const text = maskPersonalData(cleanText(value));

  if (text.length <= DESCRIPTION_MAX_LENGTH) {
    return text || null;
  }

  return `${text.slice(0, DESCRIPTION_MAX_LENGTH - 1).trimEnd()}…`;
}

// E-mails and numbers (documents, phones, postal codes, dates) never leave a description
function maskPersonalData(text) {
  return text
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, "[e-mail]")
    .replace(/[+(]?\d[\d.\-/() ]{2,}\d/g, (match) =>
      match.replace(/\D/g, "").length >= 4 ? "[número]" : match,
    );
}

// "2026-12-03T14:22:10" in the system's time zone, or a time with its own offset, as an ISO instant
function toInstant(value, timeZone) {
  if (/(?:Z|[+-]\d{2}:?\d{2})$/.test(value)) {
    return new Date(value).toISOString();
  }

  const asUtc = new Date(`${value}Z`);

  if (Number.isNaN(asUtc.getTime())) {
    throw new SourceError({
      message:
        "O sistema de origem respondeu o chat num formato inesperado (campos: sentAt).",
      action:
        "As consultas podem ter mudado: confira o perfil apontado por SOURCE_PROFILE.",
    });
  }
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    })
      .formatToParts(asUtc)
      .map(({ type, value: part }) => [type, part]),
  );
  const zoned = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second),
  );
  const offset = zoned - Math.floor(asUtc.getTime() / 1000) * 1000;

  return new Date(asUtc.getTime() - offset).toISOString();
}

function encodeBody(format, values) {
  if (format === "json") {
    return {
      headers: { "content-type": "application/json" },
      body: JSON.stringify(values),
    };
  }

  return {
    headers: {
      "content-type": "application/x-www-form-urlencoded; charset=UTF-8",
    },
    body: new URLSearchParams(
      Object.entries(values).map(([key, value]) => [key, String(value ?? "")]),
    ).toString(),
  };
}

// "Não  encontrado" and "NAO ENCONTRADO" are the same label
function labelKey(label) {
  return String(label ?? "")
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase();
}

function digestPassword(password, digest) {
  return digest === "md5"
    ? createHash("md5").update(password, "utf8").digest("hex")
    : password;
}

function fillTemplate(template, values) {
  return Object.fromEntries(
    Object.entries(template).map(([key, value]) => {
      const placeholder =
        typeof value === "string" ? value.match(/^\{(\w+)\}$/) : null;
      return [key, placeholder ? values[placeholder[1]] : value];
    }),
  );
}

function get(object, path) {
  return path
    .split(".")
    .reduce((value, key) => (value == null ? undefined : value[key]), object);
}

// Names the fields that failed, never their values
function unexpectedFormat(error) {
  const fields = [
    ...new Set(error.issues.map((issue) => issue.path.join(".") || "(raiz)")),
  ];

  return new SourceError({
    cause: error,
    message: `O sistema de origem respondeu num formato inesperado (campos: ${fields.join(", ")}).`,
    action:
      "As consultas podem ter mudado: confira o perfil apontado por SOURCE_PROFILE.",
  });
}

function isNetworkFailure(error) {
  return (
    (error instanceof TypeError && error.message === "fetch failed") ||
    error?.name === "TimeoutError" ||
    error?.name === "AbortError"
  );
}

const source = {
  connect,
};

export default source;
