// Saves the contracts as the source system's list has them now, with the status changes: the ones of a
// reading (models/reading.js) and the ones of the review queue read on its own (models/review-queue.js).

// Who had a contract that came back to the queue, for the SET of whatever saves its line again: the
// attendant of the row as it was, when it leaves "in review" to await review again, and nobody as soon as
// it no longer awaits. status: the SQL of the new status.
function returnedFrom(status) {
  return ["", "_code"]
    .map(
      (suffix) => `returned_from${suffix} = CASE
        WHEN ${status} <> 'awaiting' THEN NULL
        WHEN contracts.status = 'in_review' THEN contracts.reviewer${suffix}
        ELSE contracts.returned_from${suffix}
      END`,
    )
    .join(",\n      ");
}

// Every statement sees the rows as they were before the insert, so "previous" keeps the old statuses.
// A row refreshed after $5 is newer than what is being saved, and stays.
const SAVE_CONTRACTS = `
  WITH incoming AS (
    SELECT *
    FROM jsonb_to_recordset($1::jsonb) AS contract (
      source_code bigint,
      city_code text,
      city_name text,
      development text,
      identifier text,
      client_name text,
      seller text,
      broker text,
      reviewer text,
      reviewer_code bigint,
      sent_at timestamp,
      status text,
      source_status integer,
      status_since timestamp
    )
  ),
  previous AS (
    SELECT contracts.source_code, contracts.status
    FROM contracts
    JOIN incoming USING (source_code)
  ),
  saved AS (
    INSERT INTO contracts (
      source_code, city_code, city_name, development, identifier, client_name, seller, broker,
      reviewer, reviewer_code, sent_at, status, source_status, status_since, last_seen_at,
      last_reading_id
    )
    SELECT
      source_code, city_code, city_name, development, identifier, client_name, seller, broker,
      reviewer, reviewer_code, sent_at AT TIME ZONE $3::text, status, source_status,
      status_since AT TIME ZONE $3::text, now(), $2::uuid
    FROM incoming
    ON CONFLICT (source_code) DO UPDATE SET
      city_code = EXCLUDED.city_code,
      city_name = EXCLUDED.city_name,
      development = EXCLUDED.development,
      identifier = EXCLUDED.identifier,
      client_name = EXCLUDED.client_name,
      seller = EXCLUDED.seller,
      broker = EXCLUDED.broker,
      reviewer = EXCLUDED.reviewer,
      reviewer_code = EXCLUDED.reviewer_code,
      ${returnedFrom("EXCLUDED.status")},
      sent_at = EXCLUDED.sent_at,
      status = EXCLUDED.status,
      source_status = EXCLUDED.source_status,
      status_since = EXCLUDED.status_since,
      last_seen_at = EXCLUDED.last_seen_at,
      last_reading_id = EXCLUDED.last_reading_id
    WHERE $5::timestamptz IS NULL
      OR contracts.refreshed_at IS NULL
      OR contracts.refreshed_at < $5::timestamptz
    RETURNING id, source_code, status
  )
  INSERT INTO contract_status_changes (
    contract_id, reading_id, queue_refresh_id, previous_status, status
  )
  SELECT
    saved.id, CASE WHEN $4::uuid IS NULL THEN $2::uuid END, $4::uuid, previous.status, saved.status
  FROM saved
  LEFT JOIN previous USING (source_code)
  WHERE previous.status IS DISTINCT FROM saved.status;
`;

// client: a connection in a transaction. contracts: as the connector gives them. readingId: the reading
// they belong to from now on. With queueRefreshId, that refresh saw the status changes, not the
// reading; with readSince, a contract refreshed on its own after that moment is left as it is.
async function save(
  client,
  contracts,
  { readingId, timeZone, queueRefreshId = null, readSince = null },
) {
  const rows = contracts.map((contract) => ({
    source_code: contract.code,
    city_code: contract.cityCode,
    city_name: contract.cityName,
    development: contract.development,
    identifier: contract.identifier,
    client_name: contract.clientName,
    seller: contract.seller,
    broker: contract.broker,
    reviewer: contract.reviewer,
    reviewer_code: contract.reviewerCode,
    sent_at: contract.sentAt,
    status: contract.status,
    source_status: contract.sourceStatus,
    status_since: contract.statusSince,
  }));

  await client.query({
    text: SAVE_CONTRACTS,
    values: [
      JSON.stringify(rows),
      readingId,
      timeZone,
      queueRefreshId,
      readSince,
    ],
  });
}

const contractRows = {
  save,
  returnedFrom,
};

export default contractRows;
