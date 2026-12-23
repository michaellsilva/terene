// Where an approved contract stands with the ERP. A contract approved and not sent there is one the team
// still has to send; one whose integrations were all deleted or cancelled ("undone") has to be sent
// again. Without the database, so the screens use it too.
// The color is decoration next to the text, which always says the state in words.
const STATES = [
  {
    id: "none",
    label: "Sem integração",
    color: "#dc3c3d",
    hint: "nunca mandado para o ERP",
  },
  {
    id: "undone",
    label: "Integração desfeita",
    color: "#c47913",
    hint: "a integração foi excluída ou cancelada",
  },
  { id: "integrated", label: "Integrado", color: "#0b4a38" },
  { id: "unchecked", label: "Ainda não verificado", color: "#d5dad8" },
];

// What an approved contract still to send may be, the ones never sent first
const MISSING = ["none", "undone"];

// The filters of the approved in the contract list
const FILTERS = [
  { id: "all", label: "Todos", states: STATES.map(({ id }) => id) },
  { id: "missing", label: "Sem integração", states: MISSING },
  { id: "integrated", label: "Integrados", states: ["integrated"] },
  { id: "unchecked", label: "Sem verificação", states: ["unchecked"] },
];

const statesById = new Map(STATES.map((state) => [state.id, state]));
const filtersById = new Map(FILTERS.map((filter) => [filter.id, filter]));

function find(id) {
  return statesById.get(id) ?? statesById.get("unchecked");
}

function findFilter(id) {
  return filtersById.get(id) ?? null;
}

// The state to show of a contract, from the one saved (null: never seen), when it was seen and since when
// the contract is approved. The source system sends many contracts only after the approval, so one seen
// without integration before it says nothing about now: it counts as not checked yet.
function stateOf({ state, checkedAt, approvedAt }) {
  if (state === null) {
    return "unchecked";
  }

  return state === "none" && approvedAt !== null && checkedAt < approvedAt
    ? "unchecked"
    : state;
}

const integrationStatus = {
  states: STATES,
  missing: MISSING,
  filters: FILTERS,
  defaultFilter: "all",
  find,
  findFilter,
  stateOf,
};

export default integrationStatus;
