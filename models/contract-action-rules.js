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
// "signed": the broker's and the buyer's), where the contract may stand with the ERP ("integrations")
// and, in "elsewhere", the statuses where the menu shows it greyed out with that note. "holder": it
// changes who has the contract, so only an account that sees the attendants asks for it, and taking a
// contract in review from who has it asks one more confirmation. In the order of the menu.
const ACTIONS = [
  {
    id: "assign",
    label: "Direcionar atendimento",
    running: "Direcionando…",
    // The section of the profile's "writes" it needs
    write: "assign",
    statuses: ["awaiting", "in_review"],
    signatures: null,
    holder: true,
    elsewhere: {
      statuses: ["pending"],
      note: "O sistema de origem não direciona um contrato com pendência",
    },
  },
  {
    id: "release",
    label: "Devolver para a fila",
    running: "Devolvendo para a fila…",
    write: "release",
    statuses: ["in_review"],
    signatures: null,
    holder: true,
    elsewhere: {
      statuses: ["pending"],
      note: "Só um contrato em conferência volta para a fila",
    },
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
    id: "integrate",
    label: "Integrar com o ERP",
    running: "Integrando com o ERP…",
    write: "integrate",
    statuses: APPROVED,
    signatures: null,
    // Never sent, sent and undone, or not seen yet: the worker reads it before sending
    integrations: ["none", "undone", "unchecked"],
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

// What a worker with SOURCE_MENU_WRITES=on adds to the sections it may write (contract_refreshes.writes):
// without it in a list that has sections, the menu's actions are off there. Only the menu reads it.
const MENU_WRITES = "menu";

// What the worker says when the contract in review is with someone else since the person asked
const HOLDER_CHANGED =
  "O contrato mudou de atendente desde que a tela foi aberta.";

// Whether two readings show the contract with the same person ({ code, name }, or null for no one): by
// the source's code when both have it, by the name otherwise
function sameHolder(first, second) {
  if (
    first?.code !== null &&
    first?.code !== undefined &&
    second?.code !== null &&
    second?.code !== undefined
  ) {
    return Number(first.code) === Number(second.code);
  }

  return (first?.name ?? null) === (second?.name ?? null);
}

// What the person confirms besides the action itself, or null: "holder" when it takes a contract in
// review from who has it, "undone" when it sends to the ERP a contract whose integration was undone
function confirmation(action, { status, integrationState = "unchecked" }) {
  if (action.holder && status === "in_review") {
    return "holder";
  }

  return action.integrations && integrationState === "undone" ? "undone" : null;
}

// Why the action cannot go ahead, or null. statusSeen is the status the person saw when they clicked.
// integrationState is where the contract stands with the ERP; the worker, which has just read it, gives
// also where the person saw it (integrationSeen).
function refusal(
  action,
  {
    statusSeen,
    status,
    signatureState,
    integrationState = "unchecked",
    integrationSeen,
  },
) {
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

  if (action.integrations) {
    const justRead = integrationSeen !== undefined;

    if (!action.integrations.includes(integrationState)) {
      return "O contrato já está integrado com o ERP.";
    }

    if (justRead && integrationState === "unchecked") {
      return "A integração do contrato com o ERP não pôde ser lida agora.";
    }

    // The person confirms it for a contract they saw undone, not for one that was undone since
    if (
      justRead &&
      integrationState === "undone" &&
      integrationSeen !== "undone"
    ) {
      return "A integração do contrato foi desfeita desde que a tela foi aberta: abra o menu de novo e confirme.";
    }
  }

  return null;
}

// The menu of a contract: each action that fits its status, allowed or greyed out, with a note that
// says what it does or why not, and what it asks to be confirmed besides itself ("confirm"). pendencyLine:
// what the chat says is open, in one line, or null when the chat was not read; city: the contract's city,
// for the review team named in "Direcionar atendimento"; reviewer: the name of who has the contract, for
// an account that sees the attendants (seesReviewers); integrationState: where it stands with the ERP;
// writes: the sections of the profile's "writes" the worker that read the contract may use, with the
// menu's mark when its switch is on there, or null when that is not known.
function menu({
  status,
  signatureState,
  pendencyLine = null,
  city = null,
  reviewer = null,
  seesReviewers = true,
  integrationState = "unchecked",
  writes = null,
}) {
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
      integrationState,
    });
    // What the worker would refuse whatever the contract, and what the account may not ask for
    const closed =
      unavailable(action, writes) ??
      (action.holder && !seesReviewers
        ? 'Precisa da permissão "Vê atendentes"'
        : null);
    const allowed = refused === null && closed === null;

    items.push({
      id: action.id,
      label: action.label,
      allowed,
      note:
        closed ??
        noteOf(action, {
          status,
          signatureState,
          pendencyLine,
          city,
          reviewer,
          integrationState,
          refused,
        }),
      confirm: allowed
        ? confirmation(action, { status, integrationState })
        : null,
    });
  }

  return items;
}

// Why the worker cannot write the action, by what it said it may write when it read the contract: the
// sections of the profile and, with the menu's own switch on, the menu's mark
function unavailable(action, writes) {
  if (writes === null) {
    return null;
  }

  if (writes.length === 0) {
    return "A escrita no sistema de origem está desligada no worker";
  }

  if (!writes.includes(MENU_WRITES)) {
    return "As ações do menu estão desligadas no worker";
  }

  return writes.includes(action.write)
    ? null
    : "O perfil do sistema de origem não tem esta ação";
}

function noteOf(
  action,
  {
    status,
    signatureState,
    pendencyLine,
    city,
    reviewer,
    integrationState,
    refused,
  },
) {
  switch (action.id) {
    case "assign":
      if (status === "in_review") {
        return reviewer
          ? `Está com ${reviewer}: passa para outro assistente`
          : "Passa para outro assistente do grupo de conferência";
      }

      return city
        ? `Para um assistente do grupo de conferência de ${city}`
        : "Para um assistente do grupo de conferência da cidade";
    case "release":
      return reviewer
        ? `Está com ${reviewer}: volta para Aguardando conferência`
        : "Volta para Aguardando conferência, sem atendente";
    case "integrate":
      return refused
        ? refused.replace(/\.$/, "")
        : {
            none: "Sem integração: manda o contrato para o ERP",
            undone: "A integração foi desfeita: manda de novo, com confirmação",
            unchecked:
              "A integração ainda não foi lida: o Terene confere antes de mandar",
          }[integrationState];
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
  menuWrites: MENU_WRITES,
  holderChanged: HOLDER_CHANGED,
  find,
  isSigned,
  describeRequest,
  sameHolder,
  confirmation,
  refusal,
  menu,
};

export default contractActionRules;
