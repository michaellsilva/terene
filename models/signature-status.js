// Where an approved contract stands with its signatures. The rule of the review team: a contract is
// approved only after the broker and the buyer signed, so the first four states are the ones to chase.
// The sides sign in turn, so a sweep counts the broker as signed once a buyer signed, and the buyers
// once someone of the company signed: "missing_broker" is left only in contracts read before that, until
// the next sweep.
// The color is decoration next to the text, which always says the state in words. The hint says, in the
// report of approved contracts without signatures, what each missing state means.
const STATES = [
  {
    id: "missing_both",
    label: "Falta corretor e comprador",
    color: "#dc3c3d",
    hint: "nenhum dos dois assinou",
  },
  {
    id: "missing_broker",
    label: "Falta o corretor",
    color: "#c47913",
    hint: "o comprador já assinou",
  },
  {
    id: "missing_buyer",
    label: "Falta o comprador",
    color: "#e3c05a",
    hint: "o corretor já assinou",
  },
  {
    id: "not_sent",
    label: "Não enviado para assinatura",
    color: "#6a4ce2",
    hint: "sem pedido de assinatura",
  },
  { id: "company_only", label: "Só falta a empresa", color: "#9ba6a2" },
  { id: "signed", label: "Assinado", color: "#0b4a38" },
  { id: "unavailable", label: "Sem detalhe", color: "#d5dad8" },
  { id: "unchecked", label: "Ainda não verificado", color: "#d5dad8" },
];

// The filters of the contract list. A contract never sent to sign lacks both signatures, so it is in the
// first three.
const FILTERS = [
  {
    id: "pending",
    label: "Falta corretor ou comprador",
    states: ["missing_both", "missing_broker", "missing_buyer", "not_sent"],
  },
  {
    id: "broker",
    label: "Falta o corretor",
    states: ["missing_both", "missing_broker", "not_sent"],
  },
  {
    id: "buyer",
    label: "Falta o comprador",
    states: ["missing_both", "missing_buyer", "not_sent"],
  },
  {
    id: "company",
    label: "Só falta a empresa",
    states: ["company_only"],
  },
  { id: "signed", label: "Assinados", states: ["signed"] },
  {
    id: "unchecked",
    label: "Sem verificação",
    states: ["unavailable", "unchecked"],
  },
  {
    id: "all",
    label: "Todos",
    states: STATES.map(({ id }) => id),
  },
];

const statesById = new Map(STATES.map((state) => [state.id, state]));
const filtersById = new Map(FILTERS.map((filter) => [filter.id, filter]));

function find(id) {
  return statesById.get(id) ?? statesById.get("unchecked");
}

function findFilter(id) {
  return filtersById.get(id) ?? null;
}

const signatureStatus = {
  states: STATES,
  filters: FILTERS,
  defaultFilter: "pending",
  find,
  findFilter,
};

export default signatureStatus;
