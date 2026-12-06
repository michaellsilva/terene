// The app's contract statuses, in the order the screens show them. The external system's codes map to
// these in the source profile; a code the profile does not know becomes "unknown" and raises an alert.
// Approved, approved with pending, pending and in review keep the colors of the summaries made by hand.
// The others come from a categorical palette, and the order keeps any two neighbors in the status bar
// apart for color-blind readers too; the table under each bar repeats every value in text. The chat of the
// contracts in a status "withChat" is read after each reading, to show what is still open, and the
// signatures of the ones "withSignature" are read by the signature sweep.
const STATUSES = [
  {
    id: "approved",
    label: "Aprovado",
    color: "#0b4a38",
    main: true,
    withSignature: true,
  },
  {
    id: "approved_by_broker",
    label: "Aprovado pelo corretor",
    color: "#00b894",
  },
  {
    id: "approved_with_pending",
    label: "Aprovado com pendência",
    color: "#e3c05a",
    main: true,
    withChat: true,
    withSignature: true,
  },
  {
    id: "pending",
    label: "Com pendência",
    color: "#c47913",
    main: true,
    withChat: true,
    withSignature: true,
  },
  { id: "corrected", label: "Corrigido", color: "#257de0" },
  { id: "in_review", label: "Em conferência", color: "#9ba6a2", main: true },
  {
    id: "reviewed_awaiting_broker",
    label: "Conferido, aguardando corretor",
    color: "#6a4ce2",
  },
  {
    id: "awaiting",
    label: "Aguardando conferência",
    color: "#d5dad8",
    main: true,
  },
  { id: "unknown", label: "Status desconhecido", color: "#dc3c3d" },
  // Cancelled contracts stay out of every total
  { id: "cancelled", label: "Cancelado", color: "#5f6368", outOfTotals: true },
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
