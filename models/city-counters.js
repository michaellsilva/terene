// A reading and a signature sweep keep their counters city by city too, in the JSON array of their
// "cities" column, one object per city with its "code": an account that sees only some cities gets the
// sum of theirs (models/authorization.js).
//
// The SQL of that array with the counters of one city raised, for the SET of an UPDATE. cityCode and
// each amount are SQL expressions; the fields are names from the code, never from a request. Two
// UPDATEs of the same row wait for each other, so no count is lost.
function raise(cityCode, amounts) {
  const raised = Object.entries(amounts).reduce(
    (city, [field, amount]) =>
      `jsonb_set(${city}, '{${field}}', to_jsonb(COALESCE((city->>'${field}')::integer, 0) + ${amount}))`,
    "city",
  );

  return `COALESCE(
    (
      SELECT jsonb_agg(CASE WHEN city->>'code' = ${cityCode} THEN ${raised} ELSE city END ORDER BY position)
      FROM jsonb_array_elements(cities) WITH ORDINALITY AS element(city, position)
    ),
    cities
  )`;
}

// The city of a contract, by its id, for raise
function cityOfContract(contractId) {
  return `(SELECT city_code FROM contracts WHERE id = ${contractId})`;
}

const cityCounters = {
  raise,
  cityOfContract,
};

export default cityCounters;
