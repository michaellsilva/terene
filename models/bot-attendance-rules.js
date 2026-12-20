import contractActionRules from "#models/contract-action-rules.js";

// The review bot attending a contract by itself (models/bot-attendance.js): the steps of a review, in
// the order they come, which one is next and what a person may decide at each point. No database: the
// page uses it too, for the words of each step.

// write: the section of the profile's "writes" the step needs. A step that writes waits for a person's
// go-ahead (button: the words of it), except the first and the last, which the click itself asks for
// (asked). message: the text the step writes in the contract's chat, which the person may change before
// it goes. auto: nothing is written, so the bot goes on by itself.
const STEPS = [
  {
    id: "take",
    label: "Assumir o contrato",
    running: "Assumindo o contrato…",
    write: "take",
    asked: true,
  },
  {
    id: "announce",
    label: "Avisar no chat que a conferência começou",
    running: "Escrevendo no chat…",
    button: "Escrever no chat",
    write: "chatMessage",
    skippable: true,
    message:
      "Olá! Iniciei a conferência deste contrato. Assim que terminar, aviso aqui o resultado.",
  },
  {
    id: "integrate",
    label: "Integrar o contrato com o ERP",
    running: "Enviando para o ERP…",
    button: "Integrar",
    write: "integrate",
    skippable: true,
  },
  {
    id: "review",
    label: "Conferir o cadastro, o chat e a assinatura",
    running: "Conferindo…",
    auto: true,
  },
  {
    id: "collect",
    label: "Enviar para assinatura",
    running: "Mandando para assinatura…",
    button: "Enviar para assinatura",
    write: "collectSignature",
  },
  {
    id: "notify_sent",
    label: "Avisar no chat que foi para assinatura",
    running: "Escrevendo no chat…",
    button: "Escrever no chat",
    write: "chatMessage",
    skippable: true,
    message:
      "Conferência concluída, sem pendências. O contrato foi enviado para assinatura. Assim que o corretor e o comprador assinarem, eu aprovo.",
  },
  {
    id: "wait_signatures",
    label: "Esperar a assinatura do corretor e do comprador",
    running: "Esperando as assinaturas…",
    auto: true,
  },
  {
    id: "approve",
    label: "Aprovar",
    running: "Aprovando…",
    button: "Aprovar",
    write: "approve",
  },
  {
    id: "notify_approved",
    label: "Avisar no chat que foi aprovado",
    running: "Escrevendo no chat…",
    button: "Escrever no chat",
    write: "chatMessage",
    skippable: true,
    message: "O corretor e o comprador assinaram. Contrato aprovado.",
  },
  {
    id: "release",
    label: "Devolver para a fila",
    running: "Devolvendo para a fila…",
    write: "release",
    asked: true,
  },
];

// A step on its way: waiting for the go-ahead, for its turn or being done
const ACTIVE_STATUSES = ["waiting", "queued", "running"];

// The bot's opinions that let a contract go on to be signed and approved: nothing to fix
const CLEAN = new Set(["approve", "signature"]);

// While the bot has it, the contract is in review: any other status was set by someone else
const ATTENDED_STATUS = "in_review";

// Why the bot stopped and waits for a person, in the order the page explains them
const HOLDS = [
  {
    id: "review",
    label: "O bot achou algo a resolver",
    note: "Abrir as solicitações de correção e devolver o contrato ainda não é com o bot. Resolva no sistema de origem e peça para conferir de novo, devolva o contrato para a fila ou pare o bot.",
  },
  {
    id: "review_failed",
    label: "A conferência não terminou",
    note: "Peça para conferir de novo, devolva o contrato para a fila ou pare o bot.",
  },
  {
    id: "signature_unread",
    label: "A assinatura não pôde ser lida",
    note: "Peça para conferir de novo daqui a pouco.",
  },
  {
    id: "signature_late",
    label: "O corretor e o comprador não assinaram no prazo",
    note: "Devolver o contrato com pendência de assinatura ainda não é com o bot. Se assinarem, o bot vê pelas notificações e pede o seu ok para aprovar. Você também pode pedir para olhar as assinaturas de novo, ou parar o bot e devolver o contrato no sistema de origem.",
  },
  {
    id: "moved",
    label: "Alguém mudou o contrato no sistema de origem",
    note: "O bot não mexe num contrato que saiu da conferência dele. Confira o contrato no sistema de origem e pare o bot.",
  },
  {
    id: "release_failed",
    label: "O contrato não voltou para a fila",
    note: "Confira o contrato no sistema de origem. Depois, tente devolver de novo ou pare o bot.",
  },
];

// What a person may decide, in the order of the buttons
const DECISIONS = [
  { id: "go", label: "Fazer" },
  { id: "skip", label: "Pular" },
  { id: "review", label: "Conferir de novo" },
  { id: "look", label: "Olhar as assinaturas de novo" },
  { id: "release", label: "Devolver para a fila" },
  { id: "stop", label: "Parar o bot" },
];

// How an attendance ended
const ENDINGS = {
  done: "Aprovado pelo bot",
  released: "Devolvido para a fila",
  stopped: "Parado por uma pessoa",
  refused: "Não assumido",
  failed: "Não assumido",
};

const byId = new Map(STEPS.map((step) => [step.id, step]));
const holdsById = new Map(HOLDS.map((hold) => [hold.id, hold]));

function find(id) {
  return byId.get(id) ?? null;
}

function findHold(id) {
  return holdsById.get(id) ?? null;
}

function isClean(verdict) {
  return CLEAN.has(verdict);
}

function isActive(status) {
  return ACTIVE_STATUSES.includes(status);
}

// Over, one way or the other: nothing more happens to the step
function isSettled(status) {
  return status === "done" || status === "skipped";
}

// What comes after the last step ended. facts: steps, every step of the attendance in order, as
// { kind, status }; integrates, whether the bot is the one to send the contract to the ERP; verdict,
// the bot's latest opinion; status and signature, the contract's status and the state of its signature
// as the bot last read them. Gives { step }, the next one; { hold }, when a person has to decide; or
// { end }, how the attendance ends.
function next({ steps, integrates, verdict, status, signature }) {
  const last = steps.at(-1);
  const settled = (kind) =>
    steps.some((step) => step.kind === kind && isSettled(step.status));
  const latest = (kind) => steps.findLast((step) => step.kind === kind);

  if (!settled("take")) {
    return { end: last?.status === "refused" ? "refused" : "failed" };
  }

  if (last.kind === "release") {
    return last.status === "done"
      ? { end: "released" }
      : { hold: "release_failed" };
  }

  // Approved by the bot: only the notice is left
  if (settled("approve")) {
    return settled("notify_approved")
      ? { end: "done" }
      : { step: "notify_approved" };
  }

  if (status !== ATTENDED_STATUS) {
    return { hold: "moved" };
  }

  if (!settled("announce")) {
    return { step: "announce" };
  }

  if (integrates && !settled("integrate")) {
    return { step: "integrate" };
  }

  const review = latest("review");

  if (!review) {
    return { step: "review" };
  }

  if (review.status !== "done") {
    return { hold: "review_failed" };
  }

  if (!isClean(verdict)) {
    return { hold: "review" };
  }

  if (contractActionRules.isSigned(signature)) {
    return { step: "approve" };
  }

  if (signature === "not_sent") {
    return { step: "collect" };
  }

  if (signature === "unchecked" || signature === "unavailable") {
    return { hold: "signature_unread" };
  }

  // A request is out, the bot's or one that was there before
  if (settled("collect") && !settled("notify_sent")) {
    return { step: "notify_sent" };
  }

  return latest("wait_signatures")?.status === "late"
    ? { hold: "signature_late" }
    : { step: "wait_signatures" };
}

// Where an open attendance stands: { step, hold }. step is the one on its way or waiting for the
// go-ahead, or null when the bot stopped for a person (hold says why).
function standing(facts) {
  const last = facts.steps.at(-1);

  if (last && isActive(last.status)) {
    return { step: last, hold: null };
  }

  return { step: null, hold: next(facts).hold ?? null };
}

// The decisions a person may take on an open attendance. While a step waits for its turn or is being
// done, only stopping: the step on its way ends first.
function options(facts) {
  const { step, hold } = standing(facts);
  const settled = (kind) =>
    facts.steps.some((item) => item.kind === kind && item.status === "done");
  const moving =
    step !== null &&
    (step.status === "queued" ||
      (step.status === "running" && step.kind !== "wait_signatures"));
  const allowed = [];

  if (!moving) {
    if (step?.status === "waiting") {
      allowed.push("go");

      if (find(step.kind).skippable) {
        allowed.push("skip");
      }
    }

    if (["review", "review_failed", "signature_unread"].includes(hold)) {
      allowed.push("review");
    }

    if (hold === "signature_late") {
      allowed.push("look");
    }

    if (settled("take") && !settled("approve")) {
      allowed.push("release");
    }
  }

  allowed.push("stop");

  return allowed;
}

const botAttendanceRules = {
  steps: STEPS,
  holds: HOLDS,
  decisions: DECISIONS,
  endings: ENDINGS,
  find,
  findHold,
  isClean,
  isActive,
  isSettled,
  next,
  standing,
  options,
};

export default botAttendanceRules;
