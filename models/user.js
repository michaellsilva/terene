import database from "#infra/database.js";
import { NotFoundError, ValidationError } from "#infra/errors.js";
import password from "#infra/password.js";
import authorization from "#models/authorization.js";

// Never the password hash: only authentication reads it, with findCredentialsByEmail
const PUBLIC_COLUMNS =
  "id, username, email, features, cities, created_at, updated_at";
const USERNAME = /^[A-Za-z0-9_.-]{3,30}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const EMAIL_MAX_LENGTH = 254;
const PASSWORD_MIN_LENGTH = 8;
// scrypt takes any length; the limit keeps a huge password from tying up the server
const PASSWORD_MAX_LENGTH = 128;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// A city code of SOURCE_CITIES
const CITY_CODE = /^[\w-]{1,20}$/;
const MAX_CITIES = 100;
// A new account nobody activated in this many days gives its email and username back
const PENDING_DAYS = 7;

// A new account can do nothing until its email is confirmed by the activation link
async function create(input) {
  const values = {
    username: validUsername(input?.username),
    email: validEmail(input?.email),
    password: validPassword(input?.password),
  };

  await dropExpiredPending(values);
  await assertUnique(values);
  const passwordHash = await password.hash(values.password);

  const result = await withUniqueCheck(() =>
    database.query({
      text: `
        INSERT INTO users (username, email, password, features)
        VALUES ($1, $2, $3, $4)
        RETURNING ${PUBLIC_COLUMNS};`,
      values: [
        values.username,
        values.email,
        passwordHash,
        authorization.features.pendingActivation,
      ],
    }),
  );

  return result.rows[0];
}

// Whoever signs up with someone else's email and never activates the account does not keep that email
// (or the username) from its owner for longer than PENDING_DAYS
async function dropExpiredPending({ username, email }) {
  await database.query({
    text: `
      DELETE FROM users
      WHERE (lower(username) = lower($1) OR lower(email) = lower($2))
        AND 'read:activation_token' = ANY(features)
        AND created_at < now() - make_interval(days => $3);`,
    values: [username, email, PENDING_DAYS],
  });
}

async function findOneByUsername(username) {
  const result = await database.query({
    text: `SELECT ${PUBLIC_COLUMNS} FROM users WHERE lower(username) = lower($1);`,
    values: [String(username ?? "")],
  });

  if (result.rowCount === 0) {
    throw new NotFoundError({
      message: "O nome de usuário informado não foi encontrado.",
      action: "Confira se o nome de usuário está certo.",
    });
  }

  return result.rows[0];
}

async function findOneById(id) {
  const result = UUID.test(String(id))
    ? await database.query({
        text: `SELECT ${PUBLIC_COLUMNS} FROM users WHERE id = $1;`,
        values: [id],
      })
    : { rowCount: 0, rows: [] };

  if (result.rowCount === 0) {
    throw new NotFoundError({
      message: "Usuário não encontrado.",
      action: "Confira se o id do usuário está certo.",
    });
  }

  return result.rows[0];
}

// The account with this email, or null
async function findOneByEmail(email) {
  const result = await database.query({
    text: `SELECT ${PUBLIC_COLUMNS} FROM users WHERE lower(email) = lower($1);`,
    values: [String(email ?? "").trim()],
  });

  return result.rows[0] ?? null;
}

// For authentication only: the user and the stored hash, or null
async function findCredentialsByEmail(email) {
  const result = await database.query({
    text: `SELECT ${PUBLIC_COLUMNS}, password FROM users WHERE lower(email) = lower($1);`,
    values: [String(email ?? "").trim()],
  });

  if (result.rowCount === 0) {
    return null;
  }

  const { password: passwordHash, ...user } = result.rows[0];
  return { user, passwordHash };
}

// Changes the username, the email or the password; whatever is left out stays as it was
async function update(username, input) {
  const current = await findOneByUsername(username);
  const values = {};

  if (input?.username !== undefined) {
    values.username = validUsername(input.username);
  }

  if (input?.email !== undefined) {
    values.email = validEmail(input.email);
  }

  if (input?.password !== undefined) {
    values.password = await password.hash(validPassword(input.password));
  }

  if (Object.keys(values).length === 0) {
    throw new ValidationError({
      message: "Nada para atualizar.",
      action: "Envie username, email ou password.",
    });
  }

  await assertUnique(values, current.id);

  const result = await withUniqueCheck(() =>
    database.query({
      text: `
        UPDATE users SET
          username = COALESCE($2, username),
          email = COALESCE($3, email),
          password = COALESCE($4, password),
          updated_at = now()
        WHERE id = $1
        RETURNING ${PUBLIC_COLUMNS};`,
      values: [
        current.id,
        values.username ?? null,
        values.email ?? null,
        values.password ?? null,
      ],
    }),
  );

  return result.rows[0];
}

// Every account, for the users page
async function findAll() {
  const result = await database.query(
    `SELECT ${PUBLIC_COLUMNS} FROM users ORDER BY lower(username);`,
  );

  return result.rows;
}

// What an administrator changes on the users page: the cities the account sees (null for every city,
// the ones read now and the ones that come later), whether it may read the source system again
// ("Pode buscar": Ler agora, Atualizar and Verificar assinaturas) and whether it sees the attendant of
// each contract ("Vê atendentes"). What is left out stays as it was.
async function updatePermissions(username, input) {
  const current = await findOneByUsername(username);
  const changesCities = input?.cities !== undefined;
  const changesSearch = input?.search !== undefined;
  const changesReviewers = input?.reviewers !== undefined;

  if (!changesCities && !changesSearch && !changesReviewers) {
    throw new ValidationError({
      message: "Nada para atualizar.",
      action: "Envie cities, search, reviewers ou mais de um.",
    });
  }

  const cities = changesCities ? validCities(input.cities) : null;
  const toggles = [
    changesSearch && {
      on: validSearch(input.search),
      features: authorization.features.search,
    },
    changesReviewers && {
      on: validReviewers(input.reviewers, current),
      features: authorization.features.reviewer,
    },
  ].filter(Boolean);
  const added = toggles
    .filter(({ on }) => on)
    .flatMap(({ features }) => features);
  const removed = toggles
    .filter(({ on }) => !on)
    .flatMap(({ features }) => features);

  const result = await database.query({
    text: `
      UPDATE users SET
        cities = CASE WHEN $2::boolean THEN $3::varchar[] ELSE cities END,
        features = CASE
          WHEN cardinality($4::varchar[]) = 0 AND cardinality($5::varchar[]) = 0 THEN features
          ELSE ARRAY(
            SELECT DISTINCT feature FROM unnest(features || $4::varchar[]) AS feature
            WHERE feature <> ALL($5::varchar[])
            ORDER BY 1
          )
        END,
        updated_at = now()
      WHERE id = $1
      RETURNING ${PUBLIC_COLUMNS};`,
    values: [current.id, changesCities, cities, added, removed],
  });

  return result.rows[0];
}

async function setFeatures(userId, features) {
  const result = await database.query({
    text: `
      UPDATE users SET features = $2, updated_at = now()
      WHERE id = $1
      RETURNING ${PUBLIC_COLUMNS};`,
    values: [userId, features],
  });

  return result.rows[0];
}

async function addFeatures(userId, features) {
  const result = await database.query({
    text: `
      UPDATE users
      SET features = ARRAY(SELECT DISTINCT unnest(features || $2::varchar[]) ORDER BY 1), updated_at = now()
      WHERE id = $1
      RETURNING ${PUBLIC_COLUMNS};`,
    values: [userId, features],
  });

  return result.rows[0];
}

async function removeFeatures(userId, features) {
  const result = await database.query({
    text: `
      UPDATE users
      SET features = ARRAY(SELECT unnest(features) EXCEPT SELECT unnest($2::varchar[]) ORDER BY 1),
        updated_at = now()
      WHERE id = $1
      RETURNING ${PUBLIC_COLUMNS};`,
    values: [userId, features],
  });

  return result.rows[0];
}

// null is every city; a list, only those codes, each once
function validCities(value) {
  if (value === null) {
    return null;
  }

  const codes = Array.isArray(value)
    ? value.map((code) => (Number.isSafeInteger(code) ? String(code) : code))
    : null;

  if (
    !codes ||
    codes.length > MAX_CITIES ||
    !codes.every((code) => typeof code === "string" && CITY_CODE.test(code))
  ) {
    throw new ValidationError({
      message:
        "Informe as cidades como uma lista de códigos, ou null para todas.",
      action: 'Envie, por exemplo, { "cities": ["10", "20"] }.',
    });
  }

  return [...new Set(codes)].sort();
}

function validSearch(value) {
  if (typeof value !== "boolean") {
    throw new ValidationError({
      message: "Informe search como true ou false.",
      action:
        "true deixa a conta pedir leituras ao sistema de origem; false tira essa permissão.",
    });
  }

  return value;
}

// An administrator always sees the attendants: taking it away would hide them from who gives it
function validReviewers(value, account) {
  if (typeof value !== "boolean") {
    throw new ValidationError({
      message: "Informe reviewers como true ou false.",
      action:
        "true deixa a conta ver o atendente de cada contrato; false tira essa permissão.",
    });
  }

  if (!value && authorization.isAdministrator(account)) {
    throw new ValidationError({
      message: "Um administrador sempre vê os atendentes.",
      action:
        "Para tirar essa permissão, tire antes as de administrador da conta com npm run users:grant -- <usuario> --revoke.",
    });
  }

  return value;
}

function validUsername(value) {
  const username = typeof value === "string" ? value.trim() : "";

  if (!USERNAME.test(username)) {
    throw new ValidationError({
      message:
        "O nome de usuário precisa ter de 3 a 30 caracteres: letras sem acento, números, ponto, hífen ou sublinhado.",
      action: 'Escolha um nome de usuário como "maria.silva".',
    });
  }

  return username;
}

// Only addresses of the domains in AUTH_ALLOWED_EMAIL_DOMAINS: the app shows the company's contracts
function validEmail(value) {
  const email = typeof value === "string" ? value.trim().toLowerCase() : "";

  if (email.length > EMAIL_MAX_LENGTH || !EMAIL.test(email)) {
    throw new ValidationError({
      message: "O email informado não é válido.",
      action: "Confira o email e tente de novo.",
    });
  }

  const domains = allowedDomains();

  if (domains.length === 0) {
    throw new ValidationError({
      message: "O cadastro está fechado: nenhum domínio de email foi liberado.",
      action:
        "Quem administra o Terene precisa preencher AUTH_ALLOWED_EMAIL_DOMAINS.",
    });
  }

  if (!domains.includes(email.split("@").at(-1))) {
    throw new ValidationError({
      message: "Use o seu email da empresa.",
      action: "O endereço precisa ser do domínio da empresa.",
    });
  }

  return email;
}

function validPassword(value) {
  if (
    typeof value !== "string" ||
    value.length < PASSWORD_MIN_LENGTH ||
    value.length > PASSWORD_MAX_LENGTH
  ) {
    throw new ValidationError({
      message: `A senha precisa ter de ${PASSWORD_MIN_LENGTH} a ${PASSWORD_MAX_LENGTH} caracteres.`,
      action: "Escolha outra senha.",
    });
  }

  return value;
}

function allowedDomains() {
  return (process.env.AUTH_ALLOWED_EMAIL_DOMAINS ?? "")
    .split(",")
    .map((domain) => domain.trim().toLowerCase().replace(/^@/, ""))
    .filter(Boolean);
}

async function assertUnique({ username, email }, exceptId = null) {
  if (username !== undefined) {
    const taken = await database.query({
      text: "SELECT 1 FROM users WHERE lower(username) = lower($1) AND id IS DISTINCT FROM $2;",
      values: [username, exceptId],
    });

    if (taken.rowCount > 0) {
      throw usernameTaken();
    }
  }

  if (email !== undefined) {
    const taken = await database.query({
      text: "SELECT 1 FROM users WHERE lower(email) = lower($1) AND id IS DISTINCT FROM $2;",
      values: [email, exceptId],
    });

    if (taken.rowCount > 0) {
      throw emailTaken();
    }
  }
}

// Two requests at the same moment both pass assertUnique; the unique indexes stop the second one
async function withUniqueCheck(run) {
  try {
    return await run();
  } catch (error) {
    if (
      error.code === "23505" &&
      error.constraint === "users_username_unique"
    ) {
      throw usernameTaken();
    }

    if (error.code === "23505" && error.constraint === "users_email_unique") {
      throw emailTaken();
    }

    throw error;
  }
}

function usernameTaken() {
  return new ValidationError({
    message: "O nome de usuário informado já está em uso.",
    action: "Escolha outro nome de usuário.",
  });
}

function emailTaken() {
  return new ValidationError({
    message: "O email informado já está em uso.",
    action: "Faça login com esse email ou use outro.",
  });
}

// The new password's hash, after the same checks as at sign-up
async function hashNewPassword(value) {
  return password.hash(validPassword(value));
}

const user = {
  create,
  hashNewPassword,
  validEmail,
  findOneByUsername,
  findOneById,
  findOneByEmail,
  findCredentialsByEmail,
  update,
  findAll,
  updatePermissions,
  setFeatures,
  addFeatures,
  removeFeatures,
};

export default user;
