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

// The "Atendimento" tab of the review bot's page (components/bot-tabs.js): hand a contract awaiting
// review to the bot, which takes it as a reviewer does, one at a time, and follow it step by step. Every
// step that changes the source system waits for the go-ahead of a person who may change contracts
// (create:contract_action), who may also change the message the bot writes in the chat.
const AWAITING = "awaiting";
// While the bot has a contract, its steps are read again this often
const POLL_MS = 4_000;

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

// The attendance the page came with, kept up to date: while the bot has a contract it is read again,
// and when the attendance ends the page is loaded again, for the contracts awaiting review as they are
function useAttendance(pageAttendance) {
  const router = useRouter();
  const [attendance, setAttendance] = useState(pageAttendance);
  const [loaded, setLoaded] = useState(pageAttendance);

  if (loaded !== pageAttendance) {
    setLoaded(pageAttendance);
    setAttendance(pageAttendance);
  }

  const open = Boolean(attendance?.open);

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
    if (!open) {
      return undefined;
    }

    const timer = setInterval(reload, POLL_MS);
    return () => clearInterval(timer);
  }, [open, reload]);

  // The attendance ended, by itself or by a person's click: the page is loaded again
  const wasOpen = useRef(open);

  useEffect(() => {
    if (wasOpen.current && !open) {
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
  const busy = Boolean(attendance?.open) || Boolean(attendance?.busy_elsewhere);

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

  async function decide(decision, extra = {}) {
    setSending(true);
    setNotice(null);

    const { ok, body } = await post(
      `/api/v1/bot-attendances/${attendance.open.id}/decisions`,
      { decision, ...extra },
    );

    if (ok) {
      setAttendance((current) => ({
        ...current,
        open: body.status === "open" ? body : null,
      }));
      await reload();
    } else {
      setNotice({ tone: "critical", text: errorText(body) });
      await reload();
    }

    setSending(false);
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

            {attendance?.open && (
              <AttendanceCard
                item={attendance.open}
                canAct={canAct}
                sending={sending}
                onDecide={decide}
              />
            )}

            {attendance?.busy_elsewhere && (
              <Notice tone="warning">
                O bot está com um contrato de uma cidade que a sua conta não vê.
                Ele atende um contrato de cada vez.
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
                  : busy
                    ? "O bot atende um contrato de cada vez: termine ou pare o atendimento em andamento para deixar outro com ele."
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

// The contract the bot has: what it is, where the bot stopped and each step, with the buttons of what a
// person may decide now
function AttendanceCard({ item, canAct, sending, onDecide }) {
  const status = contractStatus.find(item.contract_status);
  const signature = signatureStatus.find(item.signature_state);
  const hold = item.hold && botAttendanceRules.findHold(item.hold);
  const verdict = item.verdict && reviewRules.findVerdict(item.verdict);

  return (
    <section className={styles.card} aria-labelledby="attendance-title">
      <div className={styles.cardHead}>
        <h2 id="attendance-title" className={styles.cardTitle}>
          {`Com o bot: ${unitOf(item)}`}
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

function Step({ step, canAct, sending, options, onDecide }) {
  const definition = botAttendanceRules.find(step.kind);
  const [text, setText] = useState(step.text ?? "");
  const waiting = step.status === "waiting";
  const note = noteOf(step);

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
              {options.includes("skip") && (
                <button
                  type="button"
                  className={layout.secondaryButton}
                  disabled={sending}
                  onClick={() => onDecide("skip", { step_id: step.id })}
                >
                  Pular
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </li>
  );
}

// What a person may decide besides the step that waits: check again, look at the signatures again, give
// the contract back to the queue or stop the bot. The last two ask once more.
function Options({ item, sending, onDecide }) {
  const [confirming, setConfirming] = useState(null);
  const shown = ["review", "look", "release", "stop"].filter((id) =>
    item.options.includes(id),
  );

  if (shown.length === 0) {
    return null;
  }

  if (confirming) {
    const question =
      confirming === "release"
        ? "Devolver o contrato para a fila de conferência? O bot sai do contrato."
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
          {confirming === "release" ? "Devolver" : "Parar"}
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
            id === "release" || id === "stop" ? setConfirming(id) : onDecide(id)
          }
        >
          {botAttendanceRules.decisions.find((item) => item.id === id).label}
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
      return step.kind === "wait_signatures" && step.due_at
        ? `Esperando até ${timeOf(step.due_at)}`
        : (definition?.running ?? "Fazendo…");
    case "done":
      return step.finished_at
        ? `Feito às ${timeOf(step.finished_at)}`
        : "Feito";
    case "skipped":
      return "Pulado";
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

// What else the page says of a step: why it was refused or failed, and what it found
function noteOf(step) {
  if (step.error?.message) {
    return [step.error.message, step.error.action].filter(Boolean).join(" ");
  }

  const result = step.result ?? {};

  if (step.kind === "take" && step.status === "done") {
    if (result.integrated) {
      return "O contrato já estava integrado com o ERP.";
    }

    return (
      {
        city: "O contrato não está integrado, e nesta cidade quem integra é o estande.",
        after_review:
          "O produto deste contrato só é integrado depois da conferência aprovada.",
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
