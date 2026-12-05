import database from "#infra/database.js";
import { NotFoundError, ValidationError } from "#infra/errors.js";

const ROLES = ["user", "admin"];
const PUBLIC_COLUMNS = "id, email, name, role, created_at, updated_at";
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Any company account becomes a user on its first login. Emails in ADMIN_EMAILS become admins when
// they sign in; taking an email off the list does not demote anyone.
async function upsertFromGoogle({ googleSub, email, name }) {
  const role = adminEmails().includes(email) ? "admin" : "user";

  const result = await database.query({
    text: `
      INSERT INTO users (google_sub, email, name, role)
      VALUES ($1, $2, $3, $4)
      ON CONFLICT (google_sub) DO UPDATE SET
        email = EXCLUDED.email,
        name = EXCLUDED.name,
        role = CASE WHEN EXCLUDED.role = 'admin' THEN 'admin' ELSE users.role END,
        updated_at = now()
      RETURNING ${PUBLIC_COLUMNS};`,
    values: [googleSub, email, name, role],
  });

  return result.rows[0];
}

async function findAll() {
  const result = await database.query(
    `SELECT ${PUBLIC_COLUMNS} FROM users ORDER BY created_at, email;`,
  );
  return result.rows;
}

async function updateRole(id, role) {
  if (!ROLES.includes(role)) {
    throw new ValidationError({
      message: "Perfil inválido.",
      action: `Use um destes perfis: ${ROLES.join(", ")}.`,
    });
  }

  const result = UUID_PATTERN.test(id)
    ? await database.query({
        text: `
          UPDATE users SET role = $2, updated_at = now()
          WHERE id = $1
          RETURNING ${PUBLIC_COLUMNS};`,
        values: [id, role],
      })
    : { rows: [] };

  if (!result.rows[0]) {
    throw new NotFoundError({
      message: "Usuário não encontrado.",
      action: "Verifique se o id do usuário está certo.",
    });
  }

  return result.rows[0];
}

function adminEmails() {
  return (process.env.ADMIN_EMAILS ?? "")
    .split(",")
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean);
}

const user = {
  upsertFromGoogle,
  findAll,
  updateRole,
};

export default user;
