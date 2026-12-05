import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { ServiceError, SourceError } from "#infra/errors.js";

// Read-only client for the external system that holds the contracts. This repository is public, so the
// address and the account come from the environment (.env.local on the developer's machine) and the
// details of the queries (paths, parameters and field names) come from a profile file outside git.
// The client knows two calls, sign in and the contract list, and refuses any other path.

const REQUEST_TIMEOUT_MS = 60_000;
const NETWORK_ATTEMPTS = 3;
const RETRY_DELAY_MS = 1_000;
const SESSION_LOST = Symbol("session lost");

const REQUIRED_SETTINGS = [
  "SOURCE_URL",
  "SOURCE_LOGIN",
  "SOURCE_PASSWORD",
  "SOURCE_PROFILE",
  "SOURCE_CITY",
];

const fieldPath = z.string().min(1);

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
    // Request body: "{city}", "{page}" and "{pageSize}" are filled in for each page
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
    }),
    // The system's status code ("none" when the contract has no review yet) to the app's status
    statuses: z.record(z.string(), z.string()),
  }),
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

// Only these fields leave the answer: everything else, personal data included, is dropped here
const contractSchema = z.object({
  code: z.number().int().positive(),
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
    city: process.env.SOURCE_CITY,
    profile,
  };
}

// Signs in and returns a session that reads the whole contract list, one pass per call
async function connect() {
  const { url, login, password, city, profile } = await loadConfiguration();
  const cookies = new Map();
  const allowedPaths = new Set([
    profile.signIn.path,
    profile.contractList.path,
  ]);

  async function call(path, { headers, body }) {
    if (!allowedPaths.has(path)) {
      throw new SourceError({
        message: "Consulta fora da lista permitida.",
        action: "O Terene só lê a lista de contratos.",
      });
    }

    for (let attempt = 1; ; attempt++) {
      try {
        const response = await fetch(new URL(path, url), {
          method: "POST",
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

  async function fetchPage(page) {
    const { contractList } = profile;
    const answer = await call(contractList.path, {
      headers: { "content-type": "application/json" },
      body: JSON.stringify(
        fillTemplate(contractList.body, {
          city,
          page,
          pageSize: contractList.pageSize,
        }),
      ),
    });

    if ([301, 302, 303, 401, 403].includes(answer.status)) {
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

  function toContract(item) {
    const { fields, statuses } = profile.contractList;
    const parsed = contractSchema.safeParse({
      code: get(item, fields.code),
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

    return { ...contract, status: statuses[statusKey] ?? "unknown" };
  }

  // One pass over every page. The list can change while it is read, so a pass is complete only when
  // every page reported the same total and no contract came twice.
  async function readContracts() {
    const contracts = [];
    const reportedTotals = new Set();
    let totalPages = 1;

    for (let page = 1; page <= totalPages; page++) {
      let result = await fetchPage(page);

      if (result === SESSION_LOST) {
        await signIn();
        result = await fetchPage(page);
      }

      if (result === SESSION_LOST) {
        throw new SourceError({
          message: "O sistema de origem não manteve a sessão do robô.",
        });
      }

      totalPages = result.totalPages;
      reportedTotals.add(result.totalRecords);
      contracts.push(...result.items.map(toContract));
    }

    const codes = new Set(contracts.map((contract) => contract.code));
    const complete =
      codes.size === contracts.length &&
      reportedTotals.size === 1 &&
      reportedTotals.has(contracts.length);

    return {
      contracts: contracts.sort((first, second) => first.code - second.code),
      complete,
      duplicates: contracts.length - codes.size,
      reportedTotals: [...reportedTotals],
    };
  }

  await signIn();

  return {
    city,
    timeZone: profile.timeZone,
    readContracts,
  };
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
