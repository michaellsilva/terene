import Head from "next/head";
import { useRouter } from "next/router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Dot, unitOf, WorkerWarning } from "#components/bot-queue.js";
import BotHeader from "#components/bot-tabs.js";
import ContractGroups from "#components/contract-groups.js";
import ForbiddenPage from "#components/forbidden-page.js";
import { countOf, formatInteger, formatMoment } from "#components/format.js";
import NoCities from "#components/no-cities.js";
import { Notice } from "#components/notice.js";
import PlacePickers from "#components/place-pickers.js";
import SearchBox, { HeaderTools } from "#components/search-box.js";
import TopBar from "#components/top-bar.js";
import controller from "#infra/controller.js";
import { ServiceError, ValidationError } from "#infra/errors.js";
import authorization from "#models/authorization.js";
import botAttendanceRules from "#models/bot-attendance-rules.js";
import botMessages from "#models/bot-messages.js";
import botAttendance from "#models/bot-attendance.js";
import botReview from "#models/bot-review.js";
import contractSearch from "#models/contract-search.js";
import contractStatus from "#models/contract-status.js";
import contract from "#models/contract.js";
import reviewRules from "#models/review-rules.js";
import signatureStatus from "#models/signature-status.js";
import styles from "../../styles/bot-attendance.module.css";
import lists from "../../styles/list.module.css";
import layout from "../../styles/layout.module.css";

// The "Atendimento" tab of the review bot's page (components/bot-tabs.js): the contracts the bot attends
// as a reviewer does, step by step, the ones that wait for a person first. The bot picks one at each of
// its times, or a person hands it one from the list. Every step that changes the source system waits for
// the go-ahead of a person who may change contracts (create:contract_action), who may also change the
// message the bot writes in the chat.
const AWAITING = "awaiting";
// While the bot has a contract, its steps are read again this often; without one, a contract it picks
// shows up in this other time
const POLL_MS = 4_000;
const IDLE_POLL_MS = 60_000;

export const getServerSideProps = controller.guardPage(
  "read:audit",
  loadProps,
  { list: null },
);

async function loadProps({ query }, user) {
  try {
    const place = {
      user,
      city: single(query.cidade),
      development: single(query.empreendimento),
    };
    const [list, attendance, overview] = await Promise.all([
      contract.listLatest({ ...place, status: AWAITING }),
      botAttendance.overview(user),
      botReview.overview(place),
    ]);

    return {
      props: {
        list: {
          latestReading: list.latestReading,
          cities: list.cities,
          city: list.city,
          developments: list.developments,
          development: list.development,
          contracts: list.contracts.map((item) => ({
            source_code: item.source_code,
            city: item.city,
            development: item.development,
            identifier: item.identifier,
            block: item.block,
            lot: item.lot,
            broker: item.broker,
            ...(item.reviewer !== undefined && { reviewer: item.reviewer }),
            status: item.status,
          })),
        },
        attendance,
        overview,
        databaseError: null,
      },
    };
  } catch (error) {
    // A place that does not exist goes back to the page without it
    if (error instanceof ValidationError) {
      return {
        redirect: { destination: "/bot/atendimento", permanent: false },
      };
    }

    if (!(error instanceof ServiceError)) {
      throw error;
    }

    return {
      props: {
        list: null,
        attendance: null,
        databaseError: { message: error.message, action: error.action },
      },
    };
  }
}

export default function AttendancePage(props) {
  if (props.forbidden) {
    return <ForbiddenPage user={props.user} title="Bot de conferência" />;
  }

  return <Attend {...props} />;
}

// The attendances the page came with, kept up to date: while the bot has a contract they are read
// again, and when one ends the page is loaded again, for the contracts awaiting review as they are
function useAttendance(pageAttendance) {
  const router = useRouter();
  const [attendance, setAttendance] = useState(pageAttendance);
  const [loaded, setLoaded] = useState(pageAttendance);

  if (loaded !== pageAttendance) {
    setLoaded(pageAttendance);
    setAttendance(pageAttendance);
  }

  const open = attendance?.open.length ?? 0;

  const reload = useCallback(async () => {
    try {
      const response = await fetch("/api/v1/bot-attendances");

      if (!response.ok) {
        return null;
      }

      const body = await response.json();
      setAttendance(body);
      return body;
    } catch {
      return null;
    }
  }, []);

  useEffect(() => {
    const timer = setInterval(reload, open > 0 ? POLL_MS : IDLE_POLL_MS);
    return () => clearInterval(timer);
  }, [open, reload]);

  // An attendance ended, by itself or by a person's click: the page is loaded again
  const wasOpen = useRef(open);

  useEffect(() => {
    if (open < wasOpen.current) {
      router.replace(router.asPath, undefined, { scroll: false });
    }

    wasOpen.current = open;
  }, [open, router]);

  return { attendance, setAttendance, reload };
}

function Attend({
  user,
  list,
  attendance: pageAttendance,
  overview = null,
  databaseError,
}) {
  const { attendance, setAttendance, reload } = useAttendance(pageAttendance);
  const [search, setSearch] = useState("");
  const [confirming, setConfirming] = useState(null);
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState(null);
  const seesNoCity = authorization.visibleCities(user)?.length === 0;
  const canAct = authorization.can(user, "create:contract_action");
  const shown = useMemo(
    () => (list ? contractSearch.filter(list.contracts, search) : []),
    [list, search],
  );
  const searching = contractSearch.isActive(search);
  const today = attendance?.today ?? null;
  const full = today !== null && today.used >= today.limit;
  const busy = Boolean(attendance?.busy) || full;

  async function handOver(item) {
    setSending(true);
    setNotice(null);

    const { ok, body } = await post("/api/v1/bot-attendances", {
      source_code: item.source_code,
    });

    if (ok) {
      setConfirming(null);
      setNotice({
        tone: "success",
        text: `O bot vai assumir o contrato ${item.source_code} (${unitOf(item)}). Acompanhe cada passo abaixo.`,
      });
      await reload();
    } else {
      setNotice({ tone: "critical", text: errorText(body) });
    }

    setSending(false);
  }

  // Gives whether the decision was taken, for what the person typed to stay when it was not
  async function decide(id, decision, extra = {}) {
    setSending(true);
    setNotice(null);

    const { ok, body } = await post(`/api/v1/bot-attendances/${id}/decisions`, {
      decision,
      ...extra,
    });

    if (ok) {
      setAttendance((current) => ({
        ...current,
        open: current.open.flatMap((item) =>
          item.id !== id ? [item] : body.status === "open" ? [body] : [],
        ),
      }));
      await reload();
    } else {
      setNotice({ tone: "critical", text: errorText(body) });
      await reload();
    }

    setSending(false);

    return ok;
  }

  return (
    <>
      <Head>
        <title>Terene · Atendimento do bot</title>
      </Head>
      <TopBar user={user} />
      <main className={`${layout.page} ${layout.wide}`}>
        <BotHeader
          current="attend"
          overview={list?.latestReading && !seesNoCity ? overview : null}
          positionAt={list?.latestReading?.position_at ?? null}
          place={list}
          pickers={
            list?.latestReading &&
            !seesNoCity && (
              <HeaderTools>
                <PlacePickers data={list} hrefFor={hrefFor} />
                <SearchBox
                  value={search}
                  onChange={setSearch}
                  placeholder="Corretor, atendente, QD 12, código"
                />
              </HeaderTools>
            )
          }
        />

        {databaseError && (
          <Notice tone="critical">
            {`${databaseError.message} ${databaseError.action}`}
          </Notice>
        )}

        {list && seesNoCity && <NoCities />}

        {list && !seesNoCity && !list.latestReading && (
          <div className={layout.empty}>
            <p>
              Nenhuma leitura concluída ainda. A leitura roda toda madrugada.
            </p>
          </div>
        )}

        {list?.latestReading && !seesNoCity && (
          <>
            <WorkerWarning state={overview?.worker_state} />
            {notice && <Notice tone={notice.tone}>{notice.text}</Notice>}

            {attendance && <Standing attendance={attendance} />}

            {attendance?.open.map((item) => (
              <AttendanceCard
                key={item.id}
                item={item}
                canAct={canAct}
                sending={sending}
                onDecide={(decision, extra) => decide(item.id, decision, extra)}
              />
            ))}

            {attendance?.busy_elsewhere && (
              <Notice tone="warning">
                O bot está com um contrato de uma cidade que a sua conta não vê.
                Ele confere um contrato de cada vez.
              </Notice>
            )}

            <section className={lists.list} aria-labelledby="awaiting-title">
              <div className={lists.toolbar}>
                <h2 id="awaiting-title" className={lists.title}>
                  Aguardando conferência
                  <span className={lists.count}>
                    {searching
                      ? `${formatInteger(shown.length)} de ${countOf(list.contracts.length, "contrato", "contratos")}`
                      : countOf(shown.length, "contrato", "contratos")}
                  </span>
                </h2>
              </div>
              <p className={styles.hint}>
                {!canAct
                  ? "Só quem pode mudar contratos no sistema de origem deixa um contrato com o bot."
                  : full
                    ? "O bot já assumiu hoje o limite de contratos do dia."
                    : busy
                      ? "O bot confere um contrato de cada vez: decida o que ele espera, ou pare o atendimento, para deixar outro com ele. Os que esperam o corretor ou as assinaturas não contam."
                      : "O bot assume o contrato que você escolher, na conta dele no sistema de origem, e espera o seu ok antes de cada passo que muda alguma coisa."}
              </p>
              {shown.length === 0 ? (
                <p className={lists.listEmpty}>
                  {searching
                    ? "Nenhum contrato da lista tem o que foi buscado."
                    : "Nenhum contrato aguardando conferência."}
                </p>
              ) : (
                <ContractGroups
                  contracts={shown}
                  all={list.contracts}
                  searching={searching}
                  showCity={list.city === null && list.cities.length > 1}
                  showStatus={false}
                  detail={
                    canAct && !busy
                      ? {
                          label: "Bot",
                          render: (item) => (
                            <HandOver
                              item={item}
                              confirming={confirming === item.source_code}
                              sending={sending}
                              onAsk={() => setConfirming(item.source_code)}
                              onCancel={() => setConfirming(null)}
                              onConfirm={() => handOver(item)}
                            />
                          ),
                        }
                      : null
                  }
                />
              )}
            </section>

            {attendance?.recent?.length > 0 && (
              <Recent items={attendance.recent} />
            )}
          </>
        )}
      </main>
    </>
  );
}

// "2 esperando o seu ok · 1 em andamento · 3 de 5 contratos hoje"
function Standing({ attendance }) {
  const { open, waiting_count: waiting, today } = attendance;
  const parts = [
    waiting > 0 && `${formatInteger(waiting)} esperando o seu ok`,
    open.length > waiting &&
      `${formatInteger(open.length - waiting)} em andamento`,
    today &&
      `${formatInteger(today.used)} de ${countOf(today.limit, "contrato", "contratos")} hoje`,
  ].filter(Boolean);

  return parts.length > 0 ? (
    <p className={styles.standing} role="status">
      {parts.join(" · ")}
    </p>
  ) : null;
}

// The button that hands a contract to the bot, which asks once more before it goes
function HandOver({ item, confirming, sending, onAsk, onCancel, onConfirm }) {
  if (!confirming) {
    return (
      <button
        type="button"
        className={layout.secondaryButton}
        onClick={onAsk}
        disabled={sending}
        aria-label={`Deixar o contrato ${item.source_code} com o bot`}
      >
        Deixar com o bot
      </button>
    );
  }

  return (
    <span className={styles.confirm}>
      <button
        type="button"
        className={layout.button}
        onClick={onConfirm}
        disabled={sending}
      >
        {sending ? "Mandando…" : "Confirmar"}
      </button>
      <button
        type="button"
        className={layout.secondaryButton}
        onClick={onCancel}
        disabled={sending}
      >
        Voltar
      </button>
    </span>
  );
}

// Who wrote last in the contract's chat, as the bot last read it: a broker's answer is for the person to
// read before the next go-ahead
const CHAT_SENDERS = {
  broker: "Corretor",
  automatic: "Conferência automática",
  reviewer: "Conferência",
  admin: "Conferência",
  other: "Outro perfil",
};

// The contract the bot has: what it is, where the bot stopped and each step, with the buttons of what a
// person may decide now
function AttendanceCard({ item, canAct, sending, onDecide }) {
  const status = contractStatus.find(item.contract_status);
  const signature = signatureStatus.find(item.signature_state);
  const hold = item.hold && botAttendanceRules.findHold(item.hold);
  const verdict = item.verdict && reviewRules.findVerdict(item.verdict);
  const titleId = `attendance-${item.id}`;
  const picked = item.steps.length === 1 && item.steps[0].status === "waiting";

  return (
    <section className={styles.card} aria-labelledby={titleId}>
      <div className={styles.cardHead}>
        <h2 id={titleId} className={styles.cardTitle}>
          {`${picked ? "O bot quer assumir" : "Com o bot"}: ${unitOf(item)}`}
          <span className={styles.cardPlace}>
            {[item.development, item.city].filter(Boolean).join(" · ")}
          </span>
        </h2>
        <span className={styles.code}>{`Contrato ${item.source_code}`}</span>
      </div>

      <dl className={styles.facts}>
        <div>
          <dt>Corretor</dt>
          <dd>{item.broker ?? "—"}</dd>
        </div>
        {item.reviewer !== undefined && (
          <div>
            <dt>Atendente</dt>
            <dd>{item.reviewer ?? "—"}</dd>
          </div>
        )}
        <div>
          <dt>Status</dt>
          <dd>
            {status ? <Dot color={status.color} label={status.label} /> : "—"}
          </dd>
        </div>
        <div>
          <dt>Assinatura</dt>
          <dd>
            {signature ? (
              <Dot color={signature.color} label={signature.label} />
            ) : (
              "—"
            )}
          </dd>
        </div>
        {verdict && (
          <div>
            <dt>Parecer do bot</dt>
            <dd>
              <Dot color={verdict.color} label={verdict.label} />
            </dd>
          </div>
        )}
        {item.notices > 0 && (
          <div>
            <dt>Notificações do contrato</dt>
            <dd>
              {`${formatInteger(item.notices)}, a última em ${formatMoment(item.noticed_at)}`}
            </dd>
          </div>
        )}
        {item.last_message && (
          <div>
            <dt>Última mensagem do chat</dt>
            <dd>
              {`${CHAT_SENDERS[item.last_message.from] ?? CHAT_SENDERS.other}, ${formatMoment(item.last_message.at)}`}
            </dd>
          </div>
        )}
      </dl>

      {item.reasons?.length > 0 && (
        <ul className={styles.reasons}>
          {item.reasons.map((reason, index) => (
            <li key={index}>{reviewRules.describe(reason)}</li>
          ))}
        </ul>
      )}

      {hold && <Notice tone="warning">{`${hold.label}. ${hold.note}`}</Notice>}

      <ol className={styles.steps}>
        {item.steps.map((step) => (
          <Step
            key={step.id}
            step={step}
            fillable={fillableBefore(item.steps, step)}
            comments={commentsBefore(item.steps, step)}
            canAct={canAct}
            sending={sending}
            options={item.options}
            onDecide={onDecide}
          />
        ))}
      </ol>

      {canAct && <Options item={item} sending={sending} onDecide={onDecide} />}
    </section>
  );
}

function Step({
  step,
  fillable,
  comments,
  canAct,
  sending,
  options,
  onDecide,
}) {
  const definition = botAttendanceRules.find(step.kind);
  const [text, setText] = useState(step.text ?? "");
  const waiting = step.status === "waiting";
  const note = noteOf(step, fillable);

  return (
    <li className={`${styles.step} ${styles[step.status] ?? ""}`}>
      <span className={styles.marker} aria-hidden="true" />
      <div className={styles.stepBody}>
        <div className={styles.stepHead}>
          <span className={styles.stepLabel}>
            {definition?.label ?? step.kind}
          </span>
          <span className={styles.stepState}>{stateOf(step)}</span>
        </div>
        {note && <p className={styles.stepNote}>{note}</p>}
        {step.kind === "send_back" && waiting && (
          <ul className={styles.reasons}>
            {comments.map((comment, index) => (
              <li key={index}>{`${comment.label}: ${comment.text}`}</li>
            ))}
          </ul>
        )}
        {definition?.message && !waiting && step.text && (
          <p className={styles.quote}>{step.text}</p>
        )}
        {waiting && canAct && (
          <div className={styles.decide}>
            {definition?.message && (
              <label className={styles.messageLabel}>
                Mensagem no chat do contrato, em nome da conta do bot
                <textarea
                  className={styles.message}
                  value={text}
                  maxLength={1000}
                  onChange={(event) => setText(event.target.value)}
                />
              </label>
            )}
            <div className={styles.controls}>
              <button
                type="button"
                className={layout.button}
                disabled={
                  sending || (definition?.message && text.trim() === "")
                }
                onClick={() =>
                  onDecide("go", {
                    step_id: step.id,
                    ...(definition?.message && { text }),
                  })
                }
              >
                {definition?.button ?? "Fazer"}
              </button>
              {options.includes("asked") && (
                <button
                  type="button"
                  className={layout.secondaryButton}
                  disabled={sending}
                  onClick={() => onDecide("asked", { step_id: step.id })}
                >
                  Já pedi
                </button>
              )}
              {options.includes("skip") && (
                <button
                  type="button"
                  className={layout.secondaryButton}
                  disabled={sending}
                  onClick={() => onDecide("skip", { step_id: step.id })}
                >
                  {step.kind === "take"
                    ? "Deixar para os conferentes"
                    : "Pular"}
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </li>
  );
}

// What a person may decide besides the step that waits: check again, look at the signatures again, ask
// the broker for something the bot did not see, give the contract back to the queue or stop the bot. The
// last two ask once more, and the request opens a box for the person's words.
function Options({ item, sending, onDecide }) {
  const [confirming, setConfirming] = useState(null);
  const [request, setRequest] = useState("");
  const approved = item.steps.some(
    ({ kind, status }) => kind === "approve" && status === "done",
  );
  const shown = ["review", "look", "bill", "ask", "release", "stop"].filter(
    (id) => item.options.includes(id),
  );

  if (shown.length === 0) {
    return null;
  }

  if (confirming === "ask") {
    return (
      <div className={styles.decide}>
        <label className={styles.messageLabel}>
          O que o corretor precisa corrigir, com as suas palavras. Vai para o
          chat do contrato, em nome da conta do bot, e ele espera a resposta
          <textarea
            className={styles.message}
            value={request}
            maxLength={1000}
            onChange={(event) => setRequest(event.target.value)}
          />
        </label>
        <div className={styles.controls}>
          <button
            type="button"
            className={layout.button}
            disabled={sending || request.trim() === ""}
            onClick={async () => {
              if (await onDecide("ask", { text: request })) {
                setConfirming(null);
                setRequest("");
              }
            }}
          >
            Pedir ao corretor
          </button>
          <button
            type="button"
            className={layout.secondaryButton}
            disabled={sending}
            onClick={() => setConfirming(null)}
          >
            Voltar
          </button>
        </div>
      </div>
    );
  }

  if (confirming) {
    const question =
      confirming === "release"
        ? "Devolver o contrato para a fila de conferência? O bot sai do contrato."
        : approved
          ? "Encerrar? O contrato já está aprovado, e o que falta fica com você."
          : "Parar o bot? O contrato fica como está no sistema de origem, com a conta do bot.";

    return (
      <div className={styles.controls}>
        <span className={styles.question}>{question}</span>
        <button
          type="button"
          className={layout.button}
          disabled={sending}
          onClick={async () => {
            await onDecide(confirming);
            setConfirming(null);
          }}
        >
          {confirming === "release"
            ? "Devolver"
            : approved
              ? "Encerrar atendimento"
              : "Parar"}
        </button>
        <button
          type="button"
          className={layout.secondaryButton}
          disabled={sending}
          onClick={() => setConfirming(null)}
        >
          Voltar
        </button>
      </div>
    );
  }

  return (
    <div className={styles.controls}>
      {shown.map((id) => (
        <button
          key={id}
          type="button"
          className={layout.secondaryButton}
          disabled={sending}
          onClick={() =>
            ["ask", "release", "stop"].includes(id)
              ? setConfirming(id)
              : onDecide(id)
          }
        >
          {id === "stop" && approved
            ? "Encerrar"
            : botAttendanceRules.decisions.find((item) => item.id === id).label}
        </button>
      ))}
    </div>
  );
}

// The latest attendances that ended, of the user's cities
function Recent({ items }) {
  return (
    <section className={styles.recent} aria-labelledby="recent-title">
      <h2 id="recent-title" className={styles.recentTitle}>
        Últimos atendimentos
      </h2>
      <ul className={styles.recentList}>
        {items.map((item) => (
          <li key={item.id} className={styles.recentItem}>
            <span className={styles.recentUnit}>
              {`${unitOf(item)} · ${item.development}`}
            </span>
            <span>
              {[
                botAttendanceRules.endings[item.status] ?? item.status,
                item.finished_at && `em ${formatMoment(item.finished_at)}`,
              ]
                .filter(Boolean)
                .join(" ")}
            </span>
            {item.error?.message && (
              <span className={styles.recentError}>{item.error.message}</span>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

// "Esperando o seu ok", "Feito às 14h05"
function stateOf(step) {
  const definition = botAttendanceRules.find(step.kind);

  switch (step.status) {
    case "waiting":
      return "Esperando o seu ok";
    case "queued":
      return "Na vez";
    case "running":
      return step.kind === "wait_signatures" &&
        step.due_at &&
        new Date(step.due_at) > new Date()
        ? `Esperando até ${timeOf(step.due_at)}`
        : (definition?.running ?? "Fazendo…");
    case "done":
      return step.finished_at
        ? `Feito às ${timeOf(step.finished_at)}`
        : "Feito";
    case "skipped":
      return step.result?.asked ? "Já pedido por uma pessoa" : "Pulado";
    case "refused":
      return "Recusado";
    case "failed":
      return "Falhou";
    case "late":
      return "O prazo acabou";
    default:
      return step.status;
  }
}

// The fields that the check before a step said a document attached shows, in blank or filled in another
// way
function fillableBefore(steps, step) {
  return (
    steps
      .slice(0, steps.indexOf(step))
      .findLast(({ kind }) => kind === "review")?.result?.fillable ?? []
  );
}

// What the check before a step said to comment on the form of the review, each thing in its field
function commentsBefore(steps, step) {
  return (
    steps
      .slice(0, steps.indexOf(step))
      .findLast(({ kind }) => kind === "review")?.result?.comments ?? []
  );
}

// The fields that were in blank, and the ones filled in that the document prints another way
function byCorrection(fields) {
  return [
    fields.filter(({ corrects }) => !corrects),
    fields.filter(({ corrects }) => corrects),
  ];
}

// "cônjuge: RG e nome da mãe; cliente: nascimento"
function fieldsNote(fields) {
  return botMessages
    .fieldWords(fields)
    .map(({ who, list }) => `${who}: ${list}`)
    .join("; ");
}

// What else the page says of a step: why it was refused or failed, and what it found
function noteOf(step, fillable = []) {
  if (step.error?.message) {
    return [step.error.message, step.error.action].filter(Boolean).join(" ");
  }

  const result = step.result ?? {};

  // Only which fields, and never what goes in them: nobody sees the client's data here
  if (step.kind === "fill" && step.status === "waiting") {
    const [blank, wrong] = byCorrection(fillable);

    return [
      blank.length > 0 &&
        `Em branco no cadastro e escrito nos documentos anexados (${fieldsNote(blank)}).`,
      wrong.length > 0 &&
        `Preenchido no cadastro, mas diferente do documento anexado (${fieldsNote(wrong)}): o bot troca pelo que o documento diz.`,
      "O bot lê os documentos de novo na hora de gravar e grava só os campos acima; os valores não aparecem aqui. Com “Pular”, tudo é pedido ao corretor.",
    ]
      .filter(Boolean)
      .join(" ");
  }

  if (step.kind === "send_back" && step.status === "waiting") {
    return "O bot recusa na conferência as abas dos campos abaixo e comenta em cada um: o comentário abre a solicitação de correção no chat. Depois aprova as outras abas, escreve a mensagem e devolve o contrato ao corretor, Com pendência. Com “Pular”, a correção é pedida só pelo chat.";
  }

  if (step.kind === "send_back" && step.status === "done") {
    return `Devolvido ao corretor com ${countOf(result.comments ?? 0, "solicitação de correção", "solicitações de correção")}.`;
  }

  if (step.kind === "fill" && step.status === "done") {
    const [blank, wrong] = byCorrection(result.filled ?? []);
    const left = result.left ?? [];
    const written = [
      blank.length > 0 && `Preenchido (${fieldsNote(blank)}).`,
      wrong.length > 0 && `Corrigido (${fieldsNote(wrong)}).`,
    ].filter(Boolean);

    return [
      ...written,
      written.length === 0 &&
        (left.length > 0
          ? "Nada foi mudado."
          : "Nada foi mudado: os documentos não foram lidos do mesmo jeito duas vezes."),
      // Read at the time of writing, and not in the list the person agreed to
      left.length > 0 &&
        `Os documentos mostram também o que não estava na lista (${fieldsNote(left)}): não foi gravado e volta na próxima conferência.`,
    ]
      .filter(Boolean)
      .join(" ");
  }

  if (step.kind === "take" && step.status === "waiting") {
    return "É o contrato que espera há mais tempo. Com o seu ok, o bot assume e escreve a primeira mensagem para você aprovar.";
  }

  if (step.kind === "ask_fix" && step.status === "waiting") {
    return "Com “Já pedi”, o bot não escreve e espera a resposta do corretor. Com “Pular”, ele para e espera você.";
  }

  if (step.kind === "find_bill" && step.status === "done") {
    return billNote(result);
  }

  if (step.kind === "bill" && result.already) {
    return "A parcela já tinha boleto.";
  }

  if (step.kind === "take" && step.status === "done") {
    if (result.integrated) {
      return "O contrato já estava integrado com o ERP.";
    }

    return (
      {
        city: "O contrato não está integrado, e nesta cidade quem integra é o estande.",
        after_review: result.integrates_after
          ? "O produto deste contrato só é integrado depois da aprovação: o bot integra depois do seu ok."
          : "O produto deste contrato só é integrado depois da conferência aprovada.",
        unread: "Não deu para ler se o contrato está integrado com o ERP.",
        no_write:
          "O contrato não está integrado, e o perfil do sistema de origem não tem a integração.",
      }[result.why_not] ??
      (result.integrates
        ? "O contrato não está integrado com o ERP: o bot integra depois do seu ok."
        : null)
    );
  }

  if (step.kind === "integrate" && result.already) {
    return "O contrato já estava integrado.";
  }

  if (step.kind === "collect" && result.already) {
    return "O contrato já tinha um pedido de assinatura.";
  }

  if (step.kind === "review" && result.verdict) {
    return `Parecer: ${reviewRules.findVerdict(result.verdict).label}.`;
  }

  if (step.kind === "wait_signatures" && result.late) {
    return "Assinaram depois do prazo.";
  }

  return null;
}

// "Parcela 1 (CC): R$ 1.350,50, vence em 10/01/2027."
function billNote({ integrated, installment }) {
  if (!installment) {
    return integrated
      ? "O ERP não tem parcela da corretagem deste contrato."
      : "O contrato ainda não aparece no ERP.";
  }

  const { number, type, amount, due, issued } = installment;
  const [year, month, day] = due.split("-");
  const money = amount.toLocaleString("pt-BR", {
    style: "currency",
    currency: "BRL",
  });

  return `Parcela ${number} (${type}): ${money}, vence em ${day}/${month}/${year}.${issued ? " Já tem boleto." : ""}`;
}

// "14h05"
function timeOf(iso) {
  return formatMoment(iso).split(" às ")[1];
}

async function post(url, body) {
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    return { ok: response.ok, body: await response.json() };
  } catch {
    return {
      ok: false,
      body: {
        message: "Não deu para falar com o servidor.",
        action: "Confira a conexão e tente de novo.",
      },
    };
  }
}

function errorText(body) {
  return [body?.message, body?.action].filter(Boolean).join(" ");
}

function hrefFor({ city = null, development = null }) {
  const query = new URLSearchParams(
    Object.entries({ cidade: city, empreendimento: development }).filter(
      ([, value]) => value,
    ),
  ).toString();

  return query ? `/bot/atendimento?${query}` : "/bot/atendimento";
}

function single(value) {
  return (Array.isArray(value) ? value[0] : value) || undefined;
}
