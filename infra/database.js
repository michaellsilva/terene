import pg from "pg";
import { ServiceError } from "#infra/errors.js";

async function query(queryObject) {
  const client = await getNewClient();

  try {
    return await client.query(queryObject);
  } finally {
    await client.end();
  }
}

// DATABASE_URL may go through a pooler that changes server connection between transactions, like
// Neon's. Whatever holds a lock for a whole session, as the migrations do, asks for the direct
// connection, DATABASE_URL_UNPOOLED, when there is one.
async function getNewClient({ direct = false } = {}) {
  const client = new pg.Client({
    connectionString: direct ? directUrl() : process.env.DATABASE_URL,
    connectionTimeoutMillis: 5_000,
  });

  try {
    await client.connect();
  } catch (error) {
    throw new ServiceError({
      cause: error,
      message: "Erro na conexão com o Banco de Dados.",
    });
  }

  return client;
}

function directUrl() {
  return process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL;
}

const database = {
  query,
  getNewClient,
  directUrl,
};

export default database;
