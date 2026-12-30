import contractActionRules from "#models/contract-action-rules.js";
import reviewRules from "#models/review-rules.js";

// The review bot attending a contract by itself (models/bot-attendance.js): the steps of a review, in
// the order they come, which one is next and what a person may decide at each point. No database: the
// page uses it too, for the words of each step.

// write: the section of the profile's "writes" the step needs. A step that writes waits for a person's
// go-ahead (button: the words of it), except the ones the click itself asks for (asked): taking a
// contract a person handed to the bot, and giving it back. message: the step writes in the contract's
// chat, with the words of models/bot-messages.js, which the person may change before they go. auto:
// nothing is written, so the bot goes on by itself. waits: it is up to the broker or the client, and may
// take a day. hears: before it writes, the bot reads the chat once, and a broker who wrote since the last
// reading leaves the step for a person to decide again (the two steps that read the whole contract
// before they write see it in that reading).
const STEPS = [
  {
    id: "take",
    label: "Assumir o contrato",
    running: "Assumindo o contrato…",
    button: "Assumir",
    write: "take",
    asked: true,
    skippable: true,
  },
  {
    id: "announce",
    label: "Avisar no chat que a conferência começou",
    running: "Escrevendo no chat…",
    button: "Escrever no chat",
    write: "chatMessage",
    skippable: true,
    message: true,
  },
  {
    id: "integrate",
    label: "Integrar o contrato com o ERP",
    running: "Enviando para o ERP…",
    button: "Integrar",
    write: "integrate",
    skippable: true,
    hears: true,
  },
  {
    id: "review",
    label: "Conferir o cadastro, o chat e a assinatura",
    running: "Conferindo…",
    auto: true,
  },
  {
    id: "fill",
    label: "Corrigir o cadastro pelos documentos anexados",
    running: "Corrigindo o cadastro…",
    button: "Corrigir",
    write: "registration",
    skippable: true,
    hears: true,
  },
  {
    id: "notify_filled",
    label: "Avisar no chat o que foi corrigido",
    running: "Escrevendo no chat…",
    button: "Escrever no chat",
    write: "chatMessage",
    skippable: true,
    message: true,
    hears: true,
  },
  {
    id: "ask_fix",
    label: "Pedir a correção ao corretor",
    running: "Escrevendo no chat…",
    button: "Escrever no chat",
    write: "chatMessage",
    skippable: true,
    message: true,
    hears: true,
  },
  // What a person saw and the check did not: the words are theirs, and the bot only sends them
  {
    id: "ask_broker",
    label: "Pedir ao corretor o que você escreveu",
    running: "Escrevendo no chat…",
    button: "Escrever no chat",
    write: "chatMessage",
    skippable: true,
    message: true,
    hears: true,
  },
  {
    id: "send_back",
    label: "Devolver ao corretor com as pendências",
    running: "Devolvendo ao corretor…",
    button: "Devolver ao corretor",
    write: "sendBack",
    skippable: true,
    message: true,
  },
  {
    id: "wait_broker",
    label: "Esperar a resposta do corretor",
    running: "Esperando o corretor…",
    auto: true,
    waits: true,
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
    message: true,
    hears: true,
  },
  {
    id: "wait_signatures",
    label: "Esperar a assinatura do corretor e do comprador",
    running: "Esperando as assinaturas…",
    auto: true,
    waits: true,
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
    message: true,
  },
  {
    id: "find_bill",
    label: "Ver a parcela da corretagem no ERP",
    running: "Procurando a parcela…",
    write: "bill",
    auto: true,
  },
  {
    id: "bill",
    label: "Gerar o boleto da corretagem",
    running: "Gerando o boleto…",
    button: "Gerar o boleto",
    write: "bill",
    skippable: true,
  },
  {
    id: "send_bill",
    label: "Mandar o boleto no chat",
    running: "Mandando o boleto…",
    button: "Mandar o boleto",
    write: "bill",
    skippable: true,
    message: true,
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

// While the bot has it, the contract is in review: any other status was set by someone else. The
// exception is a contract whose broker was asked for something: a person may send it back to them with
// what is to fix, and it stays with pendencies, or corrected once they return it, while the bot waits.
// The bot sends it back itself where the source profile has the form of the review.
const ATTENDED_STATUS = "in_review";
// The steps that ask the broker for something in the chat: the bot's own words, or a person's
const REQUESTS = ["ask_fix", "ask_broker"];
const WITH_BROKER_STATUS = "pending";
const RETURNED_STATUSES = [WITH_BROKER_STATUS, "corrected"];

// Why the bot stopped and waits for a person, in the order the page explains them
const HOLDS = [
  {
    id: "review",
    label: "O bot achou algo a resolver",
    note: "Veja os motivos acima. Resolva no sistema de origem e peça para conferir de novo, devolva o contrato para a fila ou pare o bot.",
  },
  {
    id: "review_failed",
    label: "A conferência não terminou",
    note: "Peça para conferir de novo, devolva o contrato para a fila ou pare o bot.",
  },
  {
    id: "fill_failed",
    label: "A correção do cadastro não terminou como esperado",
    note: "Confira o cadastro do cliente no sistema de origem. Depois, peça para conferir de novo, devolva o contrato para a fila ou pare o bot.",
  },
  {
    id: "fill_undone",
    label: "O bot já gravou um campo que continua diferente do documento",
    note: "O bot não grava o mesmo campo duas vezes. Confira o cadastro do cliente no sistema de origem. Depois, peça para conferir de novo, devolva o contrato para a fila ou pare o bot.",
  },
  {
    id: "send_back_failed",
    label: "A devolução ao corretor não terminou",
    note: "Parte dela pode ter sido escrita, e o bot não tenta de novo. Confira a conferência do contrato no sistema de origem e termine por lá. Depois, peça para conferir de novo, devolva o contrato para a fila ou pare o bot.",
  },
  {
    id: "signature_unread",
    label: "A assinatura não pôde ser lida",
    note: "Peça para conferir de novo daqui a pouco.",
  },
  {
    id: "signature_late",
    label: "O corretor e o comprador não assinaram no prazo",
    note: "O bot continua atento às notificações e olha as assinaturas de tempos em tempos. Quando assinarem, ele pede o seu ok para aprovar. Você também pode pedir para olhar agora.",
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
  {
    id: "bill_unread",
    label: "O boleto não pôde ser visto no ERP",
    note: "O contrato já está aprovado. Peça para procurar de novo daqui a pouco, ou encerre e mande o boleto pelo sistema de origem.",
  },
  {
    id: "bill_missing",
    label: "Nenhuma parcela da corretagem para cobrar",
    note: "O contrato já está aprovado. Confira as parcelas no sistema de origem e peça para procurar de novo, ou encerre.",
  },
];

// What a person may decide, in the order of the buttons
const DECISIONS = [
  { id: "go", label: "Fazer" },
  { id: "skip", label: "Pular" },
  { id: "asked", label: "Já pedi" },
  { id: "ask", label: "Pedir correção" },
  { id: "review", label: "Conferir de novo" },
  { id: "look", label: "Olhar as assinaturas de novo" },
  { id: "bill", label: "Procurar o boleto de novo" },
  { id: "release", label: "Devolver para a fila" },
  { id: "stop", label: "Parar o bot" },
];

// How an attendance ended
const ENDINGS = {
  done: "Aprovado pelo bot",
  released: "Devolvido para a fila",
  passed: "Deixado para os conferentes",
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

// Up to the broker or the client: the bot only listens
function isWait(kind) {
  return find(kind)?.waits === true;
}

// A request to the broker, in the chat or with the contract sent back
function isRequest(kind) {
  return REQUESTS.includes(kind) || kind === "send_back";
}

// Over, one way or the other: nothing more happens to the step
function isSettled(status) {
  return status === "done" || status === "skipped";
}

// What comes after the last step ended. facts: steps, every step of the attendance in order, as
// { kind, status, result }; integrates and integratesAfter, whether the bot is the one to send the
// contract to the ERP, before the review or once it is approved; bills, whether it sends the bill of the
// commission after the approval; erpBills, whether the ERP issues that bill by itself; integrated,
// whether the contract is in the ERP; verdict, the bot's
// latest opinion; status and signature, the contract's status and the state of its signature as the bot
// last read them. Gives { step }, the next one; { hold }, when a person has to decide; or { end }, how
// the attendance ends.
function next(facts) {
  const { steps, integrates, verdict, status, signature } = facts;
  const last = steps.at(-1);
  const settled = (kind) =>
    steps.some((step) => step.kind === kind && isSettled(step.status));
  const latest = (kind) => steps.findLast((step) => step.kind === kind);

  if (latest("take")?.status !== "done") {
    return {
      end: { refused: "refused", skipped: "passed" }[last?.status] ?? "failed",
    };
  }

  if (last.kind === "release") {
    return last.status === "done"
      ? { end: "released" }
      : { hold: "release_failed" };
  }

  // Approved is an approval the bot made. One that waited when a person asked the broker for something
  // else was left out, and is offered again once the contract is checked.
  if (steps.some((step) => step.kind === "approve" && step.status === "done")) {
    return afterApproval(facts, { last, settled, latest });
  }

  if (!isAttended(status, steps)) {
    return { hold: "moved" };
  }

  // A person asked the broker for something the check did not point at: the bot waits for the answer
  // and checks the contract again, whatever its own opinion was. A request that did not go is offered
  // again, in the person's words; left out by them then, the attendance goes on as if never made.
  if (last.kind === "ask_broker" && last.status !== "skipped") {
    return { step: last.status === "done" ? "wait_broker" : "ask_broker" };
  }

  if (!settled("announce")) {
    return { step: "announce" };
  }

  if (integrates && !settled("integrate")) {
    return { step: "integrate" };
  }

  const review = latest("review");

  // The broker answered: the contract is checked again
  if (!review || (last.kind === "wait_broker" && last.status === "done")) {
    return { step: "review" };
  }

  if (review.status !== "done") {
    return { hold: "review_failed" };
  }

  if (!isClean(verdict)) {
    return verdict === "pendency"
      ? (afterFillable(steps, review) ??
          afterSendBack(steps, review, status) ??
          afterPendency(steps, review))
      : { hold: "review" };
  }

  // The signatures may take days: a registration checked too long ago is checked again before the approval
  if (contractActionRules.isSigned(signature)) {
    return {
      step: reviewRules.isOld(review.finished_at) ? "review" : "approve",
    };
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

function isAttended(status, steps) {
  return (
    status === ATTENDED_STATUS ||
    (RETURNED_STATUSES.includes(status) &&
      steps.some(
        (step) =>
          (REQUESTS.includes(step.kind) && wasAsked(step)) || wasSentBack(step),
      ))
  );
}

// Sent back to the broker by the bot, or partly: a return that failed, or that the worker left in the
// middle, after it began to write (written_at), unless the form was seen as it was before
// (result.untouched)
function wasSentBack(step) {
  return (
    step.kind === "send_back" &&
    (step.status === "done" ||
      (step.status === "failed" &&
        Boolean(step.written_at) &&
        step.result?.untouched !== true))
  );
}

// A field that a document attached shows, in blank or filled in another way, is not for the broker: the
// bot writes it, says so in the chat and checks the contract again, and only what is left then is asked
// for. Null when there is nothing of the kind, the person left the writing out, or nothing could be
// written. A writing that failed before it wrote is offered again, and so is one left alone because the
// broker had just written; one that failed after is for a person to look at, never written twice.
// Neither is a field the bot already wrote and the check still points at: somebody changed it back, or
// the document is not read the same way every time.
function afterFillable(steps, review) {
  const since = (step) => step && steps.indexOf(step) > steps.indexOf(review);
  const fill = steps.findLast((step) => step.kind === "fill");

  if (!since(fill)) {
    const fillable = review.result?.fillable ?? [];
    const written = steps
      .filter((step) => step.kind === "fill")
      .flatMap((step) => step.result?.filled ?? []);

    if (fillable.length === 0) {
      return null;
    }

    return fillable.some((field) =>
      written.some(
        (done) =>
          done.id === field.id && (done.of ?? null) === (field.of ?? null),
      ),
    )
      ? { hold: "fill_undone" }
      : { step: "fill" };
  }

  if (fill.status === "failed" || fill.result?.unheard) {
    return fill.result?.written ? { hold: "fill_failed" } : { step: "fill" };
  }

  if (fill.status !== "done" || (fill.result?.filled ?? []).length === 0) {
    return null;
  }

  const notice = steps.findLast((step) => step.kind === "notify_filled");

  return since(notice) && isSettled(notice.status)
    ? { step: "review" }
    : { step: "notify_filled" };
}

// Something for the broker to fix, where the check says in which field of the review's form each thing
// is commented (review.result.comments): the bot sends the contract back to the broker with the
// comments, once, and waits. Null when the check placed nothing or a person left the return out: then
// the broker is asked in the chat, as below. A return that failed after it began to write is for a
// person to finish, never written twice; one that failed with the form as it was is offered again.
// Checked again after the return, the contract still with the
// broker goes on waiting; given back by them with something still to fix, it is for a person: the
// second round of a review is not the bot's yet.
function afterSendBack(steps, review, status) {
  const since = (step) => steps.indexOf(step) > steps.indexOf(review);
  const sent = steps.findLast(wasSentBack);

  if (sent) {
    if (since(sent)) {
      return sent.status === "done"
        ? { step: "wait_broker" }
        : { hold: "send_back_failed" };
    }

    return status === WITH_BROKER_STATUS
      ? { step: "wait_broker" }
      : { hold: "review" };
  }

  if ((review.result?.comments ?? []).length === 0) {
    return null;
  }

  const offered = steps.findLast((step) => step.kind === "send_back");

  return offered && since(offered) && offered.status === "skipped"
    ? null
    : { step: "send_back" };
}

// Something for the broker to fix: the bot asks for it once and waits for the answer. Checked again with
// the same things still to fix, it goes on waiting without repeating itself; with other things, it asks
// again. Skipped by a person, the request leaves the contract to them, unless they say they made it
// themself: then the bot waits as if it had.
function afterPendency(steps, review) {
  const ask = steps.findLast((step) => step.kind === "ask_fix");

  if (!ask) {
    return { step: "ask_fix" };
  }

  if (steps.indexOf(ask) > steps.indexOf(review)) {
    if (wasAsked(ask)) {
      return { step: "wait_broker" };
    }

    return ask.status === "skipped" ? { hold: "review" } : { step: "ask_fix" };
  }

  const asked = steps
    .slice(0, steps.indexOf(ask))
    .findLast((step) => step.kind === "review" && step.status === "done");

  return wasAsked(ask) && sameFixes(asked, review)
    ? { step: "wait_broker" }
    : { step: "ask_fix" };
}

// Whether the broker was asked for what the step is about: by the bot, or by a person who said so
function wasAsked(step) {
  return (
    step.status === "done" ||
    (step.status === "skipped" && step.result?.asked === true)
  );
}

function sameFixes(first, second) {
  return (
    JSON.stringify(first?.result?.fixes ?? null) ===
    JSON.stringify(second?.result?.fixes ?? null)
  );
}

// Approved by the bot: the ERP, where the contract only goes now, the notice and the bill of the
// commission. The bill's installment is looked at before each try: one that already has a bill is not
// issued again.
function afterApproval(facts, { last, settled, latest }) {
  if (facts.integratesAfter && !settled("integrate")) {
    return { step: "integrate" };
  }

  if (!settled("notify_approved")) {
    return { step: "notify_approved" };
  }

  if (
    !willBill(facts) ||
    settled("send_bill") ||
    (last.kind === "bill" && last.status === "skipped")
  ) {
    return { end: "done" };
  }

  const found = latest("find_bill");

  if (!found || (last.kind === "bill" && last.status !== "done")) {
    return { step: "find_bill" };
  }

  if (found.status !== "done") {
    return { hold: "bill_unread" };
  }

  if (!found.result?.installment) {
    return { hold: "bill_missing" };
  }

  return found.result.installment.issued || settled("bill")
    ? { step: "send_bill" }
    : { step: "bill" };
}

// Whether a bill comes after the approval: the bot sends it and the contract is in the ERP, or goes
// there first
function willBill({ bills, integrated, integratesAfter, steps }) {
  const left = steps.some(
    (step) => step.kind === "integrate" && step.status === "skipped",
  );

  return bills && !left && (integrated !== false || integratesAfter);
}

// Whether the notice of the approval asks the broker if the client got the bill: where the ERP issues
// it by itself nobody sees it on the source system, and only a contract that is in the ERP has one
function asksBill({ erpBills, integrated }) {
  return erpBills === true && integrated === true;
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
  const done = (kind) =>
    facts.steps.some((item) => item.kind === kind && item.status === "done");
  const moving =
    step !== null &&
    (step.status === "queued" ||
      (step.status === "running" && !isWait(step.kind)));
  const allowed = [];

  // Picked by the bot, and nothing done yet: a person lets it take the contract or leaves it to the
  // reviewers
  if (step?.kind === "take" && step.status === "waiting") {
    return ["go", "skip"];
  }

  if (!moving) {
    if (step?.status === "waiting") {
      allowed.push("go");

      if (find(step.kind).skippable) {
        allowed.push("skip");
      }

      // Only this step stops the bot when skipped: a person who asked the broker themself says so
      if (step.kind === "ask_fix") {
        allowed.push("asked");
      }
    }

    if (
      [
        "review",
        "review_failed",
        "signature_unread",
        "fill_failed",
        "fill_undone",
        "send_back_failed",
      ].includes(hold) ||
      step?.kind === "wait_broker"
    ) {
      allowed.push("review");
    }

    if (hold === "signature_late") {
      allowed.push("look");
    }

    if (hold === "bill_unread" || hold === "bill_missing") {
      allowed.push("bill");
    }

    // Something the check did not see, once it was made: the person writes the request, which goes in
    // the place of whatever waited. Not while a request waits for the go-ahead, whose words can be
    // changed, nor with the contract out of the bot's hands.
    if (
      done("take") &&
      done("review") &&
      !done("approve") &&
      !["moved", "release_failed"].includes(hold) &&
      !(step?.status === "waiting" && isRequest(step.kind))
    ) {
      allowed.push("ask");
    }

    if (done("take") && !done("approve")) {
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
  isWait,
  isSettled,
  willBill,
  asksBill,
  next,
  standing,
  options,
};

export default botAttendanceRules;
