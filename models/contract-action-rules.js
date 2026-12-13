import contractStatus from "#models/contract-status.js";
import reviewRules from "#models/review-rules.js";
import signatureStatus from "#models/signature-status.js";

// The changes a person may ask for from a contract's menu, and what each needs. No database: the API
// uses it to say what the menu offers and to refuse a click on a stale screen, and the worker to check
// again, with the contract just read, before writing.

// The broker and the buyer signed: the request is done, or only the company is left
const SIGNED_STATES = new Set(["signed", "company_only"]);
// A request to sign was sent and not cancelled
const REQUESTED_STATES = new Set([
  "missing_both",
  "missing_broker",
  "missing_buyer",
  "company_only",
  "signed",
]);
// The statuses of a contract still on its way to approval
const ON_THEIR_WAY = reviewRules.statuses;
const APPROVED = ["approved", "approved_with_pending"];

// Each action: the statuses it is for, the signatures it needs ("signatures": the states it takes;
// "signed": the broker's and the buyer's) and, in "elsewhere", the statuses where the menu shows it
// greyed out with that note. In the order of the menu.
const ACTIONS = [
  {
    id: "assign",
    label: "Direcionar atendimento",
    running: "Direcionando…",
    // The section of the profile's "writes" it needs
    write: "assign",
    statuses: ["awaiting"],
    signatures: null,
  },
  {
    id: "approve",
    label: "Aprovar",
    running: "Aprovando…",
    write: "approve",
    statuses: [...ON_THEIR_WAY, "approved_with_pending"],
    signatures: null,
    signed: true,
  },
  {
    id: "approve_with_pending",
    label: "Aprovar com pendência",
    running: "Aprovando com pendência…",
    write: "approveWithPending",
    statuses: ON_THEIR_WAY,
    signatures: null,
  },
  {
    id: "collect_signature",
    label: "Enviar para assinatura",
    running: "Mandando para assinatura…",
    write: "collectSignature",
    statuses: APPROVED,
    // Only a contract that was never sent to be signed
    signatures: ["not_sent"],
    elsewhere: {
      statuses: ON_THEIR_WAY,
      note: "Só depois de aprovado, com ou sem pendência",
    },
  },
  {
    id: "cancel_signature",
    label: "Cancelar assinatura",
    running: "Cancelando a assinatura…",
    write: "cancelSignature",
    statuses: [...ON_THEIR_WAY, ...APPROVED],
    signatures: [...REQUESTED_STATES],
  },
];

// How a request stands, in a sentence's middle
const REQUEST_SUMMARY = {
  missing_both: "nem o corretor nem o comprador assinaram",
  missing_broker: "o comprador assinou, falta o corretor",
  missing_buyer: "o corretor assinou, falta o comprador",
  company_only: "o corretor e o comprador assinaram, só falta a empresa",
  signed: "todos assinaram",
};

// What is missing for "Aprovar", by the signature's state
const UNSIGNED = {
  missing_both: "Falta a assinatura do corretor e do comprador",
  missing_broker: "Falta a assinatura do corretor",
  missing_buyer: "Falta a assinatura do comprador",
  not_sent: "Não enviado para assinatura: falta a do corretor e a do comprador",
  unavailable: "A assinatura não pôde ser lida",
  unchecked: "A assinatura ainda não foi lida",
};

const byId = new Map(ACTIONS.map((action) => [action.id, action]));

function find(id) {
  return byId.get(id) ?? null;
}

function isSigned(state) {
  return SIGNED_STATES.has(state);
}

// "O corretor assinou, falta o comprador", or null without a request
function describeRequest(state) {
  return REQUEST_SUMMARY[state] ?? null;
}

// Why the action cannot go ahead, or null. statusSeen is the status the person saw when they clicked.
function refusal(action, { statusSeen, status, signatureState }) {
  if (status !== statusSeen) {
    return `O status do contrato mudou desde que a tela foi aberta: era ${contractStatus.find(statusSeen).label}, agora é ${contractStatus.find(status).label}.`;
  }

  if (!action.statuses.includes(status)) {
    return `"${action.label}" não vale para um contrato ${contractStatus.find(status).label}.`;
  }

  if (action.signed && !isSigned(signatureState)) {
    return `${UNSIGNED[signatureState] ?? UNSIGNED.unchecked}.`;
  }

  if (
    action.signatures !== null &&
    !action.signatures.includes(signatureState)
  ) {
    return action.id === "cancel_signature"
      ? "O contrato não tem pedido de assinatura para cancelar."
      : `O contrato já tem pedido de assinatura (${signatureStatus.find(signatureState).label}).`;
  }

  return null;
}

// The menu of a contract: each action that fits its status, allowed or greyed out, with a note that
// says what it does or why not. pendencyLine: what the chat says is open, in one line, or null when the
// chat was not read; city: the contract's city, for the review team named in "Direcionar atendimento".
function menu({ status, signatureState, pendencyLine = null, city = null }) {
  const items = [];

  for (const action of ACTIONS) {
    if (action.elsewhere?.statuses.includes(status)) {
      items.push({
        id: action.id,
        label: action.label,
        allowed: false,
        note: action.elsewhere.note,
      });
      continue;
    }

    if (!action.statuses.includes(status)) {
      continue;
    }

    const refused = refusal(action, {
      statusSeen: status,
      status,
      signatureState,
    });

    items.push({
      id: action.id,
      label: action.label,
      allowed: refused === null,
      note: noteOf(action, {
        status,
        signatureState,
        pendencyLine,
        city,
        refused,
      }),
    });
  }

  return items;
}

function noteOf(
  action,
  { status, signatureState, pendencyLine, city, refused },
) {
  switch (action.id) {
    case "assign":
      return city
        ? `Para um assistente do grupo de conferência de ${city}`
        : "Para um assistente do grupo de conferência da cidade";
    case "approve":
      return refused
        ? refused.replace(/\.$/, "")
        : "O corretor e o comprador assinaram";
    case "approve_with_pending":
      return (
        pendencyLine ??
        (status === "awaiting"
          ? "Ninguém conferiu ainda"
          : "O chat ainda não foi lido")
      );
    case "collect_signature":
      return refused
        ? signatureState === "unchecked" || signatureState === "unavailable"
          ? "A assinatura ainda não foi lida"
          : "Já tem pedido de assinatura"
        : "Para todos os signatários que o sistema marca";
    case "cancel_signature":
      return refused
        ? "Não enviado para assinatura: não há pedido para cancelar"
        : capitalize(describeRequest(signatureState));
    default:
      return null;
  }
}

function capitalize(text) {
  return text.charAt(0).toLocaleUpperCase("pt-BR") + text.slice(1);
}

const contractActionRules = {
  actions: ACTIONS,
  find,
  isSigned,
  describeRequest,
  refusal,
  menu,
};

export default contractActionRules;
