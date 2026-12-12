import database from "#infra/database.js";
import { NotFoundError, ValidationError } from "#infra/errors.js";
import authorization from "#models/authorization.js";

// Whether a person agrees with an opinion the review bot gave of a contract ("Concordo", "Discordo"),
// and in a few words what it got wrong. It changes nothing in the contract or in the source system: it
// is kept next to the opinion, to measure the bot. One answer of each person for each opinion: a new one
// takes its place.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_NOTE = 300;

const SAVE = `
  INSERT INTO review_feedback (review_id, user_id, agrees, note)
  VALUES ($1, $2, $3, $4)
  ON CONFLICT (review_id, user_id) DO UPDATE SET
    agrees = EXCLUDED.agrees,
    note = EXCLUDED.note,
    updated_at = now()
  RETURNING review_id, agrees, note, created_at, updated_at;
`;

// An opinion of a contract of a city the user does not see is not found, as if it were not there
async function give(reviewId, input, user) {
  const notFound = new NotFoundError({
    message: "Parecer do bot não encontrado.",
    action: "Verifique se o id do parecer está certo.",
  });

  if (!UUID.test(String(reviewId))) {
    throw notFound;
  }

  if (typeof input?.agrees !== "boolean") {
    throw new ValidationError({
      message: "Diga se concorda com o parecer em agrees (true ou false).",
      action:
        'Envie, por exemplo, { "agrees": false, "note": "A certidão está anexada" }.',
    });
  }

  const note = noteOf(input.note);
  const found = await database.query({
    text: `
      SELECT contracts.city_code
      FROM contract_reviews
      JOIN contracts ON contracts.id = contract_reviews.contract_id
      WHERE contract_reviews.id = $1;
    `,
    values: [reviewId],
  });

  if (
    found.rowCount === 0 ||
    !authorization.canSeeCity(user, found.rows[0].city_code)
  ) {
    throw notFound;
  }

  const saved = await database.query({
    text: SAVE,
    values: [reviewId, user.id, input.agrees, note],
  });

  return serialize(saved.rows[0]);
}

// What the bot got wrong, in a few words; blank is no note
function noteOf(value) {
  if (value === undefined || value === null) {
    return null;
  }

  if (typeof value !== "string") {
    throw new ValidationError({
      message: "A nota do parecer precisa ser um texto.",
      action: 'Envie, por exemplo, { "agrees": false, "note": "..." }.',
    });
  }

  const note = value.trim();

  if (note.length > MAX_NOTE) {
    throw new ValidationError({
      message: `A nota do parecer passa de ${MAX_NOTE} caracteres.`,
      action: "Diga em poucas palavras o que o bot errou.",
    });
  }

  return note || null;
}

function serialize(row) {
  return {
    review_id: row.review_id,
    agrees: row.agrees,
    note: row.note,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

const reviewFeedback = { give, maxNote: MAX_NOTE };

export default reviewFeedback;
