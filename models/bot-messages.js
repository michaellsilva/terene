import auditRules from "#models/audit-rules.js";
import pendencySubject from "#models/pendency-subject.js";
import reviewRules from "#models/review-rules.js";

// What the review bot writes in a contract's chat (models/bot-attendance.js), in the words a reviewer
// uses with a broker: short, straight and with more than one way to say each thing. Each message is a
// suggestion: the person who gives the go-ahead reads it first and may change it. No database.
const TIME_ZONE = "America/Sao_Paulo";
const MAX_LENGTH = 1000;
const GREETING = /^(bom dia|boa tarde|boa noite)(?=[\s,!.]|$)/i;

const TEXTS = {
  // The first message of the conversation is the only one with the greeting and with the block and the
  // lot: a broker with more than one sale has to know which contract it is about, and what comes after
  // goes straight to the point
  announce: [
    ({ hello, which }) => `${hello}! Vou conferir o contrato${which} agora.`,
    ({ hello, which }) =>
      `${hello}! Comecei a conferir o contrato${which}, te aviso quando terminar.`,
    ({ hello, which }) =>
      `${hello}! Já estou com o contrato${which}, te aviso quando terminar.`,
  ],
  // What is to fix is in the correction requests the step opens in the chat: the message does not
  // repeat them. The broker is asked for a word in the chat, not for the contract back: not every one
  // knows how to send it back, and a message is enough for the bot to check again
  send_back: [
    () =>
      "Conferi o contrato e abri aqui no chat o que precisa ajustar. Me avisa aqui quando terminar que eu confiro de novo.",
    () =>
      "Conferi o contrato. O que falta ajustar está nas solicitações aqui do chat. Quando terminar, me avisa aqui que eu confiro de novo.",
  ],
  notify_sent: [
    () =>
      "Conferi e está tudo certo. Mandei o link para assinatura, me avisa quando assinarem?",
    () =>
      "Tudo ok com o contrato. O link de assinatura já foi, quando vocês assinarem eu aprovo.",
    () =>
      "Contrato conferido, tudo certo. Enviei para assinatura, assim que você e o cliente assinarem eu aprovo aqui.",
  ],
  // Where the ERP issues the bill by itself, the bot cannot see it: it asks the broker
  notify_approved: [
    ({ bill, asks }) =>
      bill
        ? "Contrato aprovado! Já te mando o boleto."
        : asks
          ? "Contrato aprovado! O cliente já recebeu o boleto?"
          : "Contrato aprovado! Qualquer coisa me chama aqui.",
    ({ bill, asks }) =>
      bill
        ? "Assinaturas ok, contrato aprovado. O boleto já vai."
        : asks
          ? "Assinaturas ok, contrato aprovado. O cliente já recebeu o boleto?"
          : "Assinaturas ok, contrato aprovado.",
  ],
  send_bill: [
    ({ due }) => `Segue o boleto da corretagem${due && `, vence dia ${due}`}.`,
    ({ due }) =>
      `Boleto da corretagem em anexo${due && `, vencimento ${due}`}.`,
  ],
};

// kind: the step that writes (models/bot-attendance-rules.js). seed: the attendance's id, which picks
// one of the ways to say it, always the same for the same attendance. broker, unit ("QD 01 LT 02", only
// in the first message), reasons (the bot's opinion), bill (whether a bill comes after the approval),
// asks (whether the broker is asked if the client got a bill the bot cannot see) and due (the bill's
// day, "2027-01-10") fill it in.
function write(
  kind,
  {
    seed,
    broker,
    unit = null,
    reasons,
    bill = false,
    asks = false,
    due = null,
    filled = [],
  },
  moment = new Date(),
) {
  if (kind === "ask_fix") {
    return askFix(reasons);
  }

  if (kind === "notify_filled") {
    return tellFilled(filled);
  }

  const texts = TEXTS[kind];
  const name = firstName(broker);

  return texts[pick(seed, texts.length)]({
    hello: [greetingAt(moment), name].filter(Boolean).join(", "),
    which: unit ? ` da ${unit}` : "",
    bill,
    asks,
    due: due ? `${due.slice(8, 10)}/${due.slice(5, 7)}` : "",
  });
}

// "Conferi o contrato e faltou anexar a certidão de casamento. Consegue ajustar?", or a list when there
// is more than one thing to fix
function askFix(reasons) {
  const fixes = fixesOf(reasons);

  if (fixes.length === 1) {
    return `Conferi o contrato e falta ${fixes[0]}. Consegue ajustar? Me avisa aqui que eu confiro de novo.`;
  }

  const opening = "Conferi o contrato e falta:";
  const closing = "Consegue ajustar? Me avisa aqui que eu confiro de novo.";
  const lines = [];
  let length = opening.length + closing.length + 2;

  for (const fix of fixes) {
    length += fix.length + 3;

    if (length > MAX_LENGTH) {
      break;
    }

    lines.push(`- ${fix}`);
  }

  return [opening, ...lines, closing].join("\n");
}

// The fields that a document attached shows, from the reasons of an opinion: { id, label, of, document,
// corrects }, with "of" null for the client and "spouse" for the spouse, "document" the kind of the
// document and "corrects" true for a field filled in that the document prints another way (the others
// are in blank). They are for the bot to write, not for the broker.
function fillableOf(reasons) {
  return reviewRules
    .decisive({ verdict: "pendency", reasons: reasons ?? [] })
    .filter(({ finding }) => finding?.document)
    .map(({ finding }) => ({
      id: finding.id,
      label: finding.label,
      of:
        finding.kind === "blank_spouse_field" ? "spouse" : (finding.of ?? null),
      document: finding.document,
      ...(finding.kind === "different_field" && { corrects: true }),
    }));
}

// Fields by whose they are, in words: [{ who: "cônjuge", list: "RG e nome da mãe" }]
function fieldWords(fields) {
  return [
    [null, "cliente"],
    ["spouse", "cônjuge"],
  ]
    .map(([of, who]) => ({
      who,
      labels: [
        ...new Set(
          (fields ?? [])
            .filter((field) => (field.of ?? null) === of)
            .map(({ label }) => lowerFirst(label)),
        ),
      ],
    }))
    .filter(({ labels }) => labels.length > 0)
    .map(({ who, labels }) => ({
      who,
      list: new Intl.ListFormat("pt-BR", {
        style: "long",
        type: "conjunction",
      }).format(labels),
    }));
}

// "Corrigi no cadastro do cônjuge, pelo documento anexado: RG e nome da mãe.", or a list when it is of
// two people, or when some fields were in blank and others were wrong. It only tells: the broker is not
// asked to confirm anything
function tellFilled(fields) {
  const done = [
    { said: "Preenchi", corrects: false },
    { said: "Corrigi", corrects: true },
  ]
    .map(({ said, corrects }) => ({
      said,
      words: fieldWords(
        (fields ?? []).filter((field) => Boolean(field.corrects) === corrects),
      ),
    }))
    .filter(({ words }) => words.length > 0);

  if (done.length === 1 && done[0].words.length === 1) {
    const [{ said, words }] = done;

    return `${said} no cadastro do ${words[0].who}, pelo documento anexado: ${words[0].list}.`;
  }

  if (done.length === 1) {
    return [
      `${done[0].said} no cadastro, pelos documentos anexados:`,
      ...done[0].words.map(({ who, list }) => `- ${who}: ${list}`),
    ].join("\n");
  }

  return [
    "Ajustei o cadastro pelos documentos anexados:",
    ...done.flatMap(({ said, words }) =>
      words.map(
        ({ who, list }) => `- ${said.toLowerCase()} do ${who}: ${list}`,
      ),
    ),
  ].join("\n");
}

// From this many fields of the spouse in blank on, the broker is told one thing: to fill in the whole
// registration of the spouse. A line for each field made a message too long for the chat panel.
const SPOUSE_WHOLE = 3;

// The reasons that decided a pendency, as the broker is told them: many fields of the spouse in blank
// are one reason, where the first of them was
function toFix(reasons) {
  const decisive = reviewRules.decisive({
    verdict: "pendency",
    reasons: reasons ?? [],
  });
  const blank = decisive.filter(
    ({ finding }) => finding?.kind === "blank_spouse_field",
  );

  if (blank.length < SPOUSE_WHOLE) {
    return decisive;
  }

  return decisive.flatMap((reason) =>
    !blank.includes(reason)
      ? [reason]
      : reason === blank[0]
        ? [
            {
              kind: "finding",
              finding: { kind: "blank_spouse_registration", of: "spouse" },
            },
          ]
        : [],
  );
}

// What the broker has to fix, from the reasons of an opinion: the ones that decided it, each once
function fixesOf(reasons) {
  return [...new Set(toFix(reasons).map(fixOf))];
}

// What the bot comments on the form of the review for the broker to fix, one for each finding that
// decided the opinion: { keys, text }. keys name the finding from the most exact to the least
// ("missing_attachment:identity", "identity", "missing_attachment"), for the source profile to say where
// in the form it goes. A field of the spouse is never named as the client's: "spouse:mother_name",
// "spouse". What a reviewer asked for in the chat already has its request there.
function commentsOf(reasons) {
  return toFix(reasons)
    .filter((reason) => reason.kind === "finding")
    .map((reason) => ({
      keys: placeKeys(reason.finding),
      text: sentence(fixOf(reason)),
    }));
}

function placeKeys({ kind, id, of }) {
  const ofSpouse = kind === "blank_spouse_field" || of === "spouse";

  return [
    id && `${kind}:${id}`,
    ...(ofSpouse ? [id && `spouse:${id}`, "spouse"] : [id]),
    kind,
  ].filter(Boolean);
}

// "anexar comprovante de endereço" is "Anexar comprovante de endereço."
function sentence(text) {
  const words = text.trim();

  return `${words.charAt(0).toLocaleUpperCase("pt-BR")}${words.slice(1)}${/[.!?]$/.test(words) ? "" : "."}`;
}

function fixOf(reason) {
  if (reason.kind === "request") {
    return `resolver o que foi pedido aqui no chat sobre ${lowerFirst(pendencySubject.find(reason.subject).label)}`;
  }

  const { finding } = reason;

  switch (finding.kind) {
    case "blank_field":
      return `preencher ${lowerFirst(finding.label)}`;
    case "blank_spouse_field":
      return `preencher ${lowerFirst(finding.label)} do cônjuge`;
    case "blank_spouse_registration":
      return "preencher todo o cadastro do cônjuge";
    // Only the one a model read in the document comes here: the other is not for the broker
    case "different_field":
      return `corrigir ${lowerFirst(finding.label)}${finding.of === "spouse" ? " do cônjuge" : ""}, que está diferente do documento anexado`;
    case "invalid_email":
      return "corrigir o e-mail do cliente";
    case "spouse_missing":
      return "vincular o cônjuge no cadastro";
    case "representative_missing":
      return "vincular o representante legal no cadastro";
    case "second_address":
      return {
        blank: "preencher o endereço secundário",
        partial: "completar o endereço secundário",
        same: "trocar o endereço secundário, está igual ao principal",
      }[finding.state];
    case "reference_contacts":
      return finding.count === 0
        ? `colocar ${finding.minimum} contatos de referência`
        : `colocar mais contatos de referência (tem ${finding.count}, precisa de ${finding.minimum})`;
    case "missing_attachment":
      return `anexar ${lowerFirst(finding.label)}`;
    default:
      return lowerFirst(auditRules.describe(finding));
  }
}

// A message written in the morning may only get its go-ahead in the afternoon: the greeting it opens
// with, the bot's or the one the person typed, becomes the one of the hour it goes
function greetNow(text, moment = new Date()) {
  return text.replace(GREETING, greetingAt(moment));
}

function greetingAt(moment) {
  const hour = Number(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: TIME_ZONE,
      hour: "2-digit",
      hourCycle: "h23",
    }).format(moment),
  );

  return hour < 12 ? "Bom dia" : hour < 18 ? "Boa tarde" : "Boa noite";
}

// "MARIA DAS DORES" is "Maria"
function firstName(name) {
  const first = name?.trim().split(/\s+/)[0];

  return first
    ? first.charAt(0).toLocaleUpperCase("pt-BR") +
        first.slice(1).toLocaleLowerCase("pt-BR")
    : null;
}

function pick(seed, count) {
  return Number.parseInt(String(seed).slice(0, 8), 16) % count || 0;
}

// "Nome da mãe" and "E-mail" in the middle of a sentence; "CEP" stays as it is
function lowerFirst(label) {
  return /^\p{Lu}-?\p{Ll}/u.test(label)
    ? label[0].toLowerCase() + label.slice(1)
    : label;
}

const botMessages = {
  write,
  fixesOf,
  commentsOf,
  fillableOf,
  fieldWords,
  greetNow,
};

export default botMessages;
