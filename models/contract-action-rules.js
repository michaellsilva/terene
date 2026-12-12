import contractStatus from "#models/contract-status.js";
import signatureStatus from "#models/signature-status.js";

// The changes a person may ask for on a contract's row, and what each needs. No database: the contracts
// page uses it to show the buttons, the API to refuse a click on a stale screen and the worker to check
// again, with the contract just read, before writing.

// How long an approval waits for the broker's and the buyer's signatures. Signed in time, the contract
// is approved; not signed, it stays as it was (with its pendência).
const SIGNATURE_WAIT_MINUTES = 10;

// The broker and the buyer signed: the request is done, or only the company is left
const SIGNED_STATES = new Set(["signed", "company_only"]);

const ACTIONS = [
  {
    id: "collect_signature",
    label: "Coletar assinatura",
    // On the screen while it runs
    running: "Mandando para assinatura…",
    // The section of the profile's "writes" it needs
    write: "collectSignature",
    statuses: ["approved", "approved_with_pending"],
    // Only a contract that was never sent to be signed
    signatures: ["not_sent"],
  },
  {
    id: "approve",
    label: "Aprovar",
    running: "Aprovando…",
    write: "approve",
    statuses: ["approved_with_pending"],
    signatures: null,
  },
];

const byId = new Map(ACTIONS.map((action) => [action.id, action]));

function find(id) {
  return byId.get(id) ?? null;
}

function isSigned(state) {
  return SIGNED_STATES.has(state);
}

// The actions a contract on the list allows: its status and, from the list, its signature
function available({ status, signature }) {
  return ACTIONS.filter((action) => allows(action, status, signature?.state));
}

function allows(action, status, signatureState) {
  return (
    action.statuses.includes(status) &&
    (action.signatures === null || action.signatures.includes(signatureState))
  );
}

// Why the action cannot go ahead, or null. statusSeen is the status the person saw when they clicked.
function refusal(action, { statusSeen, status, signatureState }) {
  if (status !== statusSeen) {
    return `O status do contrato mudou desde que a tela foi aberta: era ${contractStatus.find(statusSeen).label}, agora é ${contractStatus.find(status).label}.`;
  }

  if (!action.statuses.includes(status)) {
    return `"${action.label}" não vale para um contrato ${contractStatus.find(status).label}.`;
  }

  if (
    action.signatures !== null &&
    !action.signatures.includes(signatureState)
  ) {
    return `O contrato já tem pedido de assinatura (${signatureStatus.find(signatureState).label}).`;
  }

  return null;
}

const contractActionRules = {
  SIGNATURE_WAIT_MINUTES,
  actions: ACTIONS,
  find,
  isSigned,
  available,
  refusal,
};

export default contractActionRules;
