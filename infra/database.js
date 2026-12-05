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

async function getNewClient() {
  const client = new pg.Client({
    connectionString: process.env.DATABASE_URL,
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

const database = {
  query,
  getNewClient,
};

export default database;
