import auditRules from "#models/audit-rules.js";
import pendencySubject from "#models/pendency-subject.js";
import signatureStatus from "#models/signature-status.js";

// What the review bot says of one contract still on its way, looking at what a reviewer looks at: the
// registration and the attached documents (what the audit found), what the reviewers' requests in the
// chat still ask for, and the signatures. It gives an opinion and the reasons for it. The bot only
// tells: it never approves a contract and never writes to the external system. No database here, so
// the screens use it too.

// Goes up when a rule here changes: an opinion is kept with the version that gave it
const VERSION = 5;

// The color is decoration next to the text, which always says the opinion in words
const VERDICTS = [
  { id: "approve", label: "Pode aprovar", color: "#0b4a38" },
  { id: "signature", label: "Só falta assinatura", color: "#e3c05a" },
  { id: "recheck", label: "Conferir de novo", color: "#257de0" },
  { id: "pendency", label: "Tem pendência", color: "#c47913" },
  { id: "unknown", label: "Não sei", color: "#9ba6a2" },
];

// The contracts the bot gives an opinion of: the ones not approved yet
const STATUSES = auditRules.scopes.find(({ id }) => id === "open").statuses;

// Each kind of reason with the opinion it asks for, the strongest first: something to fix decides
// before something the bot could not see, and that before a request that looks answered. A registration
// read too long ago comes last: it only decides where nothing else is in the way
const KINDS = [
  { id: "finding", verdict: "pendency" },
  { id: "request", verdict: "pendency" },
  { id: "unaudited", verdict: "unknown" },
  { id: "registration", verdict: "unknown" },
  { id: "look", verdict: "unknown" },
  { id: "chat_unread", verdict: "unknown" },
  { id: "answered", verdict: "recheck" },
  { id: "new_file", verdict: "recheck" },
  { id: "signature", verdict: "signature" },
  { id: "signature_unchecked", verdict: "signature" },
  { id: "old_registration", verdict: "recheck" },
];

// How long what the audit saw in a registration is enough to approve the contract: the broker may
// change it at any time, and nothing reads it again by itself
const REGISTRATION_KEPT_DAYS = 2;
const DAY_MS = 24 * 60 * 60 * 1000;

// The team approves a contract after the broker and the buyer signed: the company signs later
const SIGNED = new Set(["signed", "company_only"]);
const NOT_SIGNED = new Set(
  signatureStatus.findFilter(signatureStatus.defaultFilter).states,
);

// The requests a file sent afterwards may answer: the ones about a document
const DOCUMENT_SUBJECTS = new Set([
  "address_proof",
  "civil_certificate",
  "identity_document",
  "attachment",
  "validity",
  "articles",
  "company",
]);
// How the requests about one subject stand, the one that decides first: one still open, one with a
// file sent after it, one the audit no longer points at
const REQUEST_STATES = ["request", "new_file", "answered"];

const verdictsById = new Map(VERDICTS.map((verdict) => [verdict.id, verdict]));
const kindRank = new Map(KINDS.map(({ id }, index) => [id, index]));
const verdictOfKind = new Map(KINDS.map(({ id, verdict }) => [id, verdict]));

// contract: { audit, items, signature }.
// - audit: { verdict, findings, facts, audited_at } as the audit saved them, or null when it never read
//   the registration;
// - items: what the chat says is still open (models/pendency.js), or null when it was not read;
// - signature: where the signatures stand (models/signature-status.js), or null when nobody looked.
// Whoever calls says "not read" too for a chat or a signature seen too long ago: a contract goes back
// to review and is printed again. In every status the three have to be known.
// Gives { verdict, reasons }, the reasons always in the same order. A contract is only "approve" when
// every rule could be told, none found anything and the registration was read in the last days.
function opine({ audit = null, items = null, signature = null }) {
  const reasons = [];
  const findings = audit?.findings ?? [];
  const audited = Boolean(audit?.verdict) && audit.verdict !== "unaudited";
  // The audit found the client and read the registration: what it does not point at is in order
  const told = audited && audit.facts?.person === "found";

  if (!audited) {
    reasons.push({ kind: "unaudited" });
  } else if (!told) {
    reasons.push({
      kind: "registration",
      state: audit.facts?.person ?? "not_found",
    });
  } else {
    for (const finding of findings) {
      reasons.push({
        kind: auditRules.isCertain(finding) ? "finding" : "look",
        finding,
      });
    }
  }

  if (items === null) {
    reasons.push({ kind: "chat_unread" });
  } else {
    reasons.push(
      ...requestsOf(
        items,
        told ? findings : null,
        told ? audit.facts.sent_since : null,
        told && audit.facts.company === true,
      ),
    );
  }

  if (!SIGNED.has(signature)) {
    reasons.push(
      NOT_SIGNED.has(signature)
        ? { kind: "signature", state: signature }
        : { kind: "signature_unchecked" },
    );
  }

  // Said only where the registration is what would let the contract be approved
  if (
    told &&
    isOld(audit.audited_at) &&
    reasons.every(({ kind }) => verdictOfKind.get(kind) === "signature")
  ) {
    reasons.push({ kind: "old_registration" });
  }

  reasons.sort(
    (first, second) =>
      kindRank.get(first.kind) - kindRank.get(second.kind) ||
      keyOf(first).localeCompare(keyOf(second), "en"),
  );

  return {
    verdict:
      KINDS.find(({ id }) => reasons.some(({ kind }) => kind === id))
        ?.verdict ?? "approve",
    reasons,
  };
}

// Whether a registration read then has to be read again before the contract is approved
function isOld(auditedAt) {
  return (
    Date.now() - new Date(auditedAt).getTime() > REGISTRATION_KEPT_DAYS * DAY_MS
  );
}

// The requests the bot does not weigh: a signature is left to the signatures themselves, and the
// partner's powers to buy in the company's name are seldom written out in the articles of association,
// so the bot does not ask for them
const IGNORED_SUBJECTS = new Set(["signature", "partner_powers"]);

// One reason for each subject the open requests are about. findings: what the audit found, or null when
// it could not tell. sentSince: how many attachments were sent after the reviewers' latest request,
// when the audit looked. company: whether the audit read the registration of a company.
function requestsOf(items, findings, sentSince, company) {
  // subject → how the requests about it stand: the one that decides first wins
  const subjects = new Map();

  for (const item of items) {
    const { subject, nature } = pendencySubject.classify(item);

    if (IGNORED_SUBJECTS.has(subject)) {
      continue;
    }

    const state =
      findings !== null && isAnswered(subject, nature, findings, company)
        ? "answered"
        : hasNewFile(subject, item, sentSince)
          ? "new_file"
          : "request";
    const previous = subjects.get(subject);

    if (
      previous === undefined ||
      REQUEST_STATES.indexOf(state) < REQUEST_STATES.indexOf(previous)
    ) {
      subjects.set(subject, state);
    }
  }

  return [...subjects]
    .filter(
      // The finding already says it
      ([subject]) =>
        !(findings ?? []).some(
          (finding) =>
            auditRules.isCertain(finding) &&
            auditRules.subjectOf(finding) === subject,
        ),
    )
    .map(([subject, kind]) => ({ kind, subject }));
}

// A request about a document may have been answered by a file sent after it: the audit counted the
// files sent after the latest request it knew of, so a request made later than that is still open
function hasNewFile(subject, item, sentSince) {
  return (
    DOCUMENT_SUBJECTS.has(subject) &&
    (sentSince?.files ?? 0) > 0 &&
    Boolean(item.at) &&
    Date.parse(item.at) <= Date.parse(sentSince.at)
  );
}

// A request looks answered when it is about something the audit can tell and the audit no longer
// points at it. A person still has to look: the bot says "check again", never "approve".
function isAnswered(subject, nature, findings, company) {
  // "Attach the documents", without saying which: answered when no document is missing
  if (subject === "attachment") {
    return !findings.some(({ kind }) => kind === "missing_attachment");
  }

  return (
    auditRules.speaksOf(subject, nature, { company }) &&
    !findings.some((finding) => auditRules.subjectOf(finding) === subject)
  );
}

// The same reason in two opinions has the same key
function keyOf(reason) {
  switch (reason.kind) {
    case "finding":
    case "look":
      return `${reason.kind}:${auditRules.keyOf(reason.finding)}`;
    case "request":
    case "answered":
    case "new_file":
      return `${reason.kind}:${reason.subject}`;
    case "registration":
    case "signature":
      return `${reason.kind}:${reason.state}`;
    default:
      return reason.kind;
  }
}

// The reason in the words of the screen
function describe(reason) {
  switch (reason.kind) {
    case "finding":
    case "look":
      return auditRules.describe(reason.finding);
    case "request":
      return `Pedido aberto no chat: ${lowerFirst(pendencySubject.find(reason.subject).label)}`;
    case "answered":
      return `Pedido que parece atendido: ${lowerFirst(pendencySubject.find(reason.subject).label)}`;
    case "new_file":
      return `Anexo novo depois do pedido: ${lowerFirst(pendencySubject.find(reason.subject).label)}`;
    case "unaudited":
      return "Cadastro ainda não auditado";
    case "registration":
      return (
        auditRules.unknownReasons[reason.state] ??
        "Não deu para ler o cadastro do cliente"
      );
    case "chat_unread":
      return "Chat ainda não lido";
    case "signature":
      return reason.state === "not_sent"
        ? signatureStatus.find(reason.state).label
        : `Assinatura: ${lowerFirst(signatureStatus.find(reason.state).label)}`;
    case "signature_unchecked":
      return "Assinatura ainda não verificada";
    case "old_registration":
      return `Cadastro lido há mais de ${REGISTRATION_KEPT_DAYS} dias`;
    default:
      return "Motivo desconhecido";
  }
}

// The reasons that decided the opinion: the ones of the kinds that ask for it
function decisive({ verdict, reasons }) {
  return reasons.filter((reason) => verdictOfKind.get(reason.kind) === verdict);
}

// The reason in a few words, for a line under its opinion, which already says the rest: "comprovante de
// endereço" of a request to check again, "falta o comprador" of a signature
function describeBriefly(reason) {
  switch (reason.kind) {
    case "answered":
    case "new_file":
      return lowerFirst(pendencySubject.find(reason.subject).label);
    case "signature":
      return lowerFirst(signatureStatus.find(reason.state).label);
    default:
      return lowerFirst(describe(reason));
  }
}

// What a contract lacks, by the name to count the contracts by. A request of a reviewer and a finding of
// the audit about the same subject are the same thing to fix; a finding the reviewers have no subject
// for goes by its own name.
function lackOf(reason) {
  const subject =
    reason.kind === "request"
      ? reason.subject
      : auditRules.subjectOf(reason.finding);

  return subject
    ? pendencySubject.find(subject).label
    : (reason.finding.label ?? auditRules.describeKind(reason.finding));
}

// "Endereço secundário" in the middle of a sentence; "CEP" stays as it is
function lowerFirst(label) {
  return /^\p{Lu}\p{Ll}/u.test(label)
    ? label[0].toLowerCase() + label.slice(1)
    : label;
}

const reviewRules = {
  version: VERSION,
  verdicts: VERDICTS,
  statuses: STATUSES,
  // The page opens on the contracts a reviewer can approve right away
  defaultVerdict: "approve",
  allVerdicts: "all",
  findVerdict: (id) => verdictsById.get(id) ?? verdictsById.get("unknown"),
  opine,
  isOld,
  keyOf,
  describe,
  decisive,
  describeBriefly,
  lackOf,
};

export default reviewRules;
