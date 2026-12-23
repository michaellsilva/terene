// What each user may do is a list of features, like "read:contract", and the cities they see. No
// database here, so the screens can use it too, to show only the buttons a person can use.

// Someone without a session can only create an account, log in, activate the account and get a new
// password by email
const ANONYMOUS_FEATURES = [
  "create:user",
  "create:session",
  "read:activation_token",
  "create:password_reset",
  "update:password_reset",
];

// A new account waits for the link in the activation email
const PENDING_ACTIVATION_FEATURES = ["read:activation_token"];

// An activated account: logging in, its own data, and seeing what the readings saved, of the cities an
// administrator gave it (users.cities: none at first)
const ACTIVATED_FEATURES = [
  "create:session",
  "read:session",
  "create:password_reset",
  "update:password_reset",
  "read:user",
  "update:user",
  "read:reading",
  "read:contract",
  "read:contract_refresh",
  "read:signature_sweep",
];

// "Pode buscar", given by an administrator on the users page: reading the source system again with
// Ler agora, Atualizar, Atualizar fila (a contract refresh of many contracts at once) and Verificar
// assinaturas
const SEARCH_FEATURES = [
  "create:reading",
  "create:contract_refresh",
  "create:signature_sweep",
];

// "Vê atendentes", given by an administrator on the users page: the attendant of each contract, in the
// list of contracts and in the reports. A new account starts without it, so a branch manager or a sales
// supervisor does not see who has each contract; the accounts made before it got it with a migration.
const REVIEWER_FEATURES = ["read:reviewer"];

// Given by an administrator with `npm run users:grant`: the database, other people's accounts and the
// audit of the clients' registrations, which only administrators see while its rules are being tuned
const PRIVILEGED_FEATURES = [
  "read:migration",
  "create:migration",
  "read:status:all",
  "update:user:others",
  "read:user:others",
  "update:user:permissions",
  "read:audit",
  "create:audit_run",
  "create:bot_review",
  "create:review_feedback",
  // The panic button of the status page: stops and restarts what the worker sends to the source system
  "update:worker",
  // Saying on the "Distribuir" window that an attendant is not reviewing, or is again
  "update:attendant",
  // An administrator always sees the attendants
  ...REVIEWER_FEATURES,
];

// Changing contracts in the source system (approve, send to be signed: models/contract-action.js). No
// kind of account has it, administrators included: it is given one account at a time with
// `npm run users:grant -- <username> --feature create:contract_action`.
const WRITE_FEATURES = ["create:contract_action"];

const ALL_FEATURES = new Set([
  ...ANONYMOUS_FEATURES,
  ...ACTIVATED_FEATURES,
  ...SEARCH_FEATURES,
  ...REVIEWER_FEATURES,
  ...PRIVILEGED_FEATURES,
  ...WRITE_FEATURES,
]);

function anonymousUser() {
  return { features: [...ANONYMOUS_FEATURES] };
}

function can(user, feature, resource) {
  if (!ALL_FEATURES.has(feature)) {
    throw new TypeError(`Unknown feature: ${feature}`);
  }

  if (!user?.features?.includes(feature)) {
    return false;
  }

  // A user changes only their own account, unless they may change the others'
  if (feature === "update:user" && resource) {
    return (
      user.id === resource.id || user.features.includes("update:user:others")
    );
  }

  return true;
}

// The codes of the cities the user sees, from users.cities: null is every city, the ones read now and
// the ones that come later. Anyone else, anonymous included, sees none.
function visibleCities(user) {
  if (user?.cities === null) {
    return null;
  }

  return Array.isArray(user?.cities) ? user.cities : [];
}

function canSeeCity(user, cityCode) {
  const cities = visibleCities(user);
  return cities === null || cities.includes(String(cityCode));
}

const CHAT_COUNTERS = ["chat_total", "chat_read", "chat_failed"];
const AUDIT_COUNTERS = [
  "target_count",
  "waiting_count",
  "audited_count",
  "failed_count",
];
const SWEEP_COUNTERS = [
  "contract_count",
  "listed_count",
  "target_count",
  "checked_count",
  "failed_count",
  "waiting_count",
  "unknown_signers",
];

// Each counter summed over the cities the user sees, from what each city counted on its own
// (models/city-counters.js). Null when the user sees none of the cities, or when one of them has no such
// counter, as in the readings and sweeps from before the counters went city by city.
function sumsOverCities(seen, fields) {
  return Object.fromEntries(
    fields.map((field) => [
      field,
      seen.length > 0 && seen.every((city) => Number.isInteger(city[field]))
        ? seen.reduce((sum, city) => sum + city[field], 0)
        : null,
    ]),
  );
}

function canSearch(user) {
  return SEARCH_FEATURES.every((feature) => user?.features?.includes(feature));
}

function canSeeReviewers(user) {
  return REVIEWER_FEATURES.every((feature) =>
    user?.features?.includes(feature),
  );
}

// An administrator, who changes the accounts' permissions on the users page
function isAdministrator(user) {
  return Boolean(user?.features?.includes("update:user:permissions"));
}

// What each kind of answer may show. Anything not listed is left out: password hashes, tokens and,
// except for the person themselves, email addresses.
function filterOutput(user, feature, output) {
  if (feature === "read:user") {
    return {
      id: output.id,
      username: output.username,
      features: output.features,
      cities: output.cities,
      created_at: output.created_at,
      updated_at: output.updated_at,
    };
  }

  // The users page, for administrators: every account with its email
  if (feature === "read:user:others") {
    return {
      id: output.id,
      username: output.username,
      email: output.email,
      features: output.features,
      cities: output.cities,
      created_at: output.created_at,
      updated_at: output.updated_at,
    };
  }

  // Someone else's account shows its permissions and cities only to who administers the accounts: they
  // would tell anyone who the administrators are and what each person checks
  if (feature === "read:user:self") {
    if (user.id !== output.id) {
      return user.features?.includes("read:user:others")
        ? filterOutput(user, "read:user", output)
        : { id: output.id, username: output.username };
    }

    return {
      id: output.id,
      username: output.username,
      email: output.email,
      features: output.features,
      cities: output.cities,
      created_at: output.created_at,
      updated_at: output.updated_at,
    };
  }

  // A reading shows the totals of the cities the user sees. Of the others, only that they are there:
  // the page counts "cidade 2 de 3" while a reading goes through them. The chat counters and the unknown
  // status codes are the ones of the user's cities.
  if (feature === "read:reading") {
    if (visibleCities(user) === null) {
      return output;
    }

    const seen =
      output.cities?.filter((city) => canSeeCity(user, city.code)) ?? [];
    const cities = output.cities?.map((city) =>
      canSeeCity(user, city.code)
        ? city
        : {
            ...city,
            name: null,
            contract_count: null,
            developments: null,
            launch_date: null,
            chat_total: null,
            chat_read: null,
            chat_failed: null,
            unknown_statuses: null,
          },
    );
    const names = new Set(
      (cities ?? []).filter((city) => city.name).map((city) => city.name),
    );
    const totals =
      output.totals?.filter((total) => names.has(total.city)) ?? null;

    return {
      ...output,
      cities: cities ?? null,
      totals,
      contract_count:
        totals && output.contract_count !== null
          ? totals.reduce((sum, total) => sum + total.count, 0)
          : output.contract_count,
      // A city a partial reading did not read keeps the chat counters of the reading that read it
      ...sumsOverCities(
        seen.filter((city) => !city.carried),
        CHAT_COUNTERS,
      ),
      unknown_statuses:
        seen.length > 0 &&
        seen.every((city) => Array.isArray(city.unknown_statuses))
          ? [...new Set(seen.flatMap((city) => city.unknown_statuses))].sort(
              (first, second) => first - second,
            )
          : null,
    };
  }

  // A signature sweep shows the counters of the user's cities, and only those cities
  if (feature === "read:signature_sweep") {
    if (visibleCities(user) === null) {
      return output;
    }

    const seen =
      output.cities?.filter((city) => canSeeCity(user, city.code)) ?? [];

    return {
      ...output,
      cities: output.cities && seen,
      ...sumsOverCities(seen, SWEEP_COUNTERS),
    };
  }

  // A refresh of the review queue shows only the user's cities
  if (feature === "read:review_queue_refresh") {
    return {
      ...output,
      cities:
        output.cities?.filter((city) => canSeeCity(user, city.code)) ?? null,
    };
  }

  // A run of the audit, like a signature sweep: the counters of the user's cities, and only those cities
  if (feature === "read:audit_run") {
    if (visibleCities(user) === null) {
      return output;
    }

    const seen =
      output.cities?.filter((city) => canSeeCity(user, city.code)) ?? [];

    return {
      ...output,
      cities: output.cities && seen,
      ...sumsOverCities(seen, AUDIT_COUNTERS),
    };
  }

  if (feature === "read:session") {
    return {
      id: output.id,
      expires_at: output.expires_at,
      created_at: output.created_at,
      updated_at: output.updated_at,
    };
  }

  if (feature === "read:activation_token") {
    return {
      id: output.id,
      user_id: output.user_id,
      used_at: output.used_at,
      expires_at: output.expires_at,
      created_at: output.created_at,
      updated_at: output.updated_at,
    };
  }

  // The token itself never goes back: it only travels in the email's link
  if (feature === "read:password_reset") {
    return {
      used_at: output.used_at,
      expires_at: output.expires_at,
      created_at: output.created_at,
      updated_at: output.updated_at,
    };
  }

  if (feature === "read:status") {
    const database = {
      max_connections: output.dependencies.database.max_connections,
      opened_connections: output.dependencies.database.opened_connections,
    };

    // The database version helps an attacker more than anyone else, so only administrators see it
    if (user.features?.includes("read:status:all")) {
      database.version = output.dependencies.database.version;
    }

    return { updated_at: output.updated_at, dependencies: { database } };
  }

  throw new TypeError(`No output filter for: ${feature}`);
}

const authorization = {
  features: {
    anonymous: ANONYMOUS_FEATURES,
    pendingActivation: PENDING_ACTIVATION_FEATURES,
    activated: ACTIVATED_FEATURES,
    search: SEARCH_FEATURES,
    reviewer: REVIEWER_FEATURES,
    privileged: PRIVILEGED_FEATURES,
    write: WRITE_FEATURES,
  },
  anonymousUser,
  can,
  visibleCities,
  canSeeCity,
  canSearch,
  canSeeReviewers,
  isAdministrator,
  filterOutput,
};

export default authorization;
