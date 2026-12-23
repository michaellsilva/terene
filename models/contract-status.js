// The app's contract statuses, in the order the screens show them, with a short label for the headers of
// the report tables. The external system's codes map to these in the source profile; a code the profile
// does not know becomes "unknown" and raises an alert. Approved, approved with pending, pending and in
// review keep the colors of the summaries made by hand, and awaiting review is red, the first thing to
// look at in a launch. The others come from a categorical palette, and
// the order keeps any two neighbors in the status bar apart for color-blind readers too; the table under
// each bar repeats every value in text. The chat of the contracts in a status "withChat" is read after
// each reading, to show what is still open, and the signatures of the ones "withSignature" are read by
// the signature sweep. The ones "withIntegration" are approved: they should be in the ERP by now. The ones
// "inQueue" are the review queue, which can be read again on its own (models/review-queue.js).
const STATUSES = [
  {
    id: "approved",
    label: "Aprovado",
    short: "Aprovado",
    color: "#0b4a38",
    main: true,
    withSignature: true,
    withIntegration: true,
  },
  {
    id: "approved_by_broker",
    label: "Aprovado pelo corretor",
    short: "Aprov. corretor",
    color: "#00b894",
  },
  {
    id: "approved_with_pending",
    label: "Aprovado com pendência",
    short: "Aprov. c/ pend.",
    color: "#e3c05a",
    main: true,
    withChat: true,
    withSignature: true,
    withIntegration: true,
  },
  {
    id: "pending",
    label: "Com pendência",
    short: "Com pend.",
    color: "#c47913",
    main: true,
    withChat: true,
    withSignature: true,
  },
  { id: "corrected", label: "Corrigido", short: "Corrigido", color: "#257de0" },
  {
    id: "in_review",
    label: "Em conferência",
    short: "Em conf.",
    color: "#9ba6a2",
    main: true,
    inQueue: true,
  },
  {
    id: "reviewed_awaiting_broker",
    label: "Conferido, aguardando corretor",
    short: "Aguard. corretor",
    color: "#6a4ce2",
  },
  {
    id: "awaiting",
    label: "Aguardando conferência",
    short: "Aguard. conf.",
    color: "#dc3c3d",
    main: true,
    inQueue: true,
  },
  {
    id: "unknown",
    label: "Status desconhecido",
    short: "Desconhecido",
    color: "#c2187a",
  },
  // Cancelled contracts stay out of every total
  {
    id: "cancelled",
    label: "Cancelado",
    short: "Cancelado",
    color: "#5f6368",
    outOfTotals: true,
  },
];

const byId = new Map(STATUSES.map((status) => [status.id, status]));

function find(id) {
  return byId.get(id) ?? byId.get("unknown");
}

const contractStatus = {
  list: STATUSES,
  find,
};

export default contractStatus;
