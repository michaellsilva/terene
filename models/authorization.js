// What each user may do is a list of features, like "read:contract". No database here, so the
// screens can use it too, to show only the buttons a person can use.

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

// An activated account: logging in, its own data, and everything a reviewer does in the app
const ACTIVATED_FEATURES = [
  "create:session",
  "read:session",
  "create:password_reset",
  "update:password_reset",
  "read:user",
  "update:user",
  "read:reading",
  "create:reading",
  "read:contract",
  "create:contract_refresh",
  "read:contract_refresh",
  "read:signature_sweep",
  "create:signature_sweep",
];

// Given by an administrator with `npm run users:grant`: the database and other people's accounts
const PRIVILEGED_FEATURES = [
  "read:migration",
  "create:migration",
  "read:status:all",
  "update:user:others",
];

const ALL_FEATURES = new Set([
  ...ANONYMOUS_FEATURES,
  ...ACTIVATED_FEATURES,
  ...PRIVILEGED_FEATURES,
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

// What each kind of answer may show. Anything not listed is left out: password hashes, tokens and,
// except for the person themselves, email addresses.
function filterOutput(user, feature, output) {
  if (feature === "read:user") {
    return {
      id: output.id,
      username: output.username,
      features: output.features,
      created_at: output.created_at,
      updated_at: output.updated_at,
    };
  }

  if (feature === "read:user:self") {
    if (user.id !== output.id) {
      return filterOutput(user, "read:user", output);
    }

    return {
      id: output.id,
      username: output.username,
      email: output.email,
      features: output.features,
      created_at: output.created_at,
      updated_at: output.updated_at,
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
    privileged: PRIVILEGED_FEATURES,
  },
  anonymousUser,
  can,
  filterOutput,
};

export default authorization;
