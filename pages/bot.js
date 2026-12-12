import Head from "next/head";
import Link from "next/link";
import { useRouter } from "next/router";
import { useCallback, useEffect, useMemo, useState } from "react";
import AccountBar from "#components/account-bar.js";
import ChipRow from "#components/chip-row.js";
import ForbiddenPage from "#components/forbidden-page.js";
import { countOf, formatInteger, formatMoment } from "#components/format.js";
import NoCities from "#components/no-cities.js";
import { Notice } from "#components/notice.js";
import { PlaceFilters } from "#components/report-parts.js";
import controller from "#infra/controller.js";
import { ServiceError, ValidationError } from "#infra/errors.js";
import authorization from "#models/authorization.js";
import botReview from "#models/bot-review.js";
import contractSearch from "#models/contract-search.js";
import contractStatus from "#models/contract-status.js";
import reviewRules from "#models/review-rules.js";
import review from "#models/review.js";
import status from "#models/status.js";
import styles from "../styles/bot.module.css";
import contracts from "../styles/contracts.module.css";
import layout from "../styles/layout.module.css";
import report from "../styles/report.module.css";

// The review bot's page, for administrators while its opinions are measured: choose contracts on their
// way and send them to the bot, which reads each one again, audits its registration and gives its
// opinion now instead of at the nightly round; follow the queue; and say whether each opinion is right.
const ALL = reviewRules.allVerdicts;
// While contracts wait or are being checked, the queue is read again this often
const POLL_MS = 4_000;
// What the page says when the worker is not there to check what is sent: nothing while it is
const WORKER_WARNINGS = {
  quiet:
    "O worker está sem sinal: os contratos mandados esperam até ele voltar.",
  stopped:
    "O worker está desligado: os contratos mandados esperam até ele voltar.",
  never:
    "O worker nunca foi ligado: os contratos mandados esperam até ele ligar.",
};

export const getServerSideProps = controller.guardPage(
  "read:audit",
  loadProps,
  { list: null },
);

async function loadProps({ query }, user) {
  try {
    const statusFilter = single(query.status) ?? null;
    const verdictFilter = single(query.parecer) ?? ALL;

    if (
      (statusFilter !== null && !reviewRules.statuses.includes(statusFilter)) ||
      (verdictFilter !== ALL &&
        !reviewRules.verdicts.some(({ id }) => id === verdictFilter))
    ) {
      throw new ValidationError({ message: "Filtro desconhecido." });
    }

    const [list, reviews, summary, worker] = await Promise.all([
      review.listLatest({
        user,
        city: single(query.cidade),
        development: single(query.empreendimento),
        verdict: ALL,
      }),
      botReview.listRecent(user),
      botReview.summarize(user),
      status.getWorker(),
    ]);

    return {
      props: {
        list: narrow(list, statusFilter, verdictFilter),
        reviews,
        summary,
        nightly: worker.nightly,
        workerState: worker.state,
        maxPerRequest: botReview.maxPerRequest,
        databaseError: null,
      },
    };
  } catch (error) {
    // A filter that does not exist goes back to the page without filters
    if (error instanceof ValidationError) {
      return { redirect: { destination: "/bot", permanent: false } };
    }

    if (!(error instanceof ServiceError)) {
      throw error;
    }

    return {
      props: {
        list: null,
        databaseError: { message: error.message, action: error.action },
      },
    };
  }
}

// The contracts of the place chosen, by status and by the bot's last opinion. The counts of each row of
// filters go with the choice made in the other one.
function narrow(list, statusFilter, verdictFilter) {
  const ofVerdict = (verdict) => (item) =>
    verdict === ALL || item.verdict === verdict;
  const ofStatus = (wanted) => (item) =>
    wanted === null || item.status === wanted;
  const byVerdict = list.contracts.filter(ofVerdict(verdictFilter));
  const byStatus = list.contracts.filter(ofStatus(statusFilter));

  return {
    latestReading: list.latestReading,
    cities: list.cities,
    city: list.city,
    developments: list.developments,
    development: list.development,
    status: statusFilter,
    verdict: verdictFilter,
    status_counts: Object.fromEntries([
      [ALL, byVerdict.length],
      ...reviewRules.statuses.map((id) => [
        id,
        byVerdict.filter(ofStatus(id)).length,
      ]),
    ]),
    verdict_counts: Object.fromEntries([
      [ALL, byStatus.length],
      ...reviewRules.verdicts.map(({ id }) => [
        id,
        byStatus.filter(ofVerdict(id)).length,
      ]),
    ]),
    contracts: byStatus.filter(ofVerdict(verdictFilter)).map((item) => ({
      source_code: item.source_code,
      city: item.city,
      development: item.development,
      identifier: item.identifier,
      block: item.block,
      lot: item.lot,
      broker: item.broker,
      reviewer: item.reviewer,
      status: item.status,
      verdict: item.verdict,
    })),
  };
}

export default function BotPage(props) {
  if (props.forbidden) {
    return <ForbiddenPage user={props.user} title="Bot de conferência" />;
  }

  return <Bot {...props} />;
}

function Bot({
  user,
  list,
  reviews: initialReviews = [],
  summary: initialSummary = null,
  nightly = null,
  workerState = null,
  maxPerRequest = 0,
  databaseError,
}) {
  const router = useRouter();
  const [queue, setQueue] = useState({
    reviews: initialReviews,
    summary: initialSummary,
  });
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState([]);
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState(null);
  const seesNoCity = authorization.visibleCities(user)?.length === 0;
  const canSend = authorization.can(user, "create:bot_review");
  const canJudge = authorization.can(user, "create:review_feedback");
  const shown = useMemo(
    () => (list ? contractSearch.filter(list.contracts, search) : []),
    [list, search],
  );
  const active = queue.reviews.some(isActive);

  // New filters bring a new page: the queue comes with it
  const [pageReviews, setPageReviews] = useState(initialReviews);

  if (pageReviews !== initialReviews) {
    setPageReviews(initialReviews);
    setQueue({ reviews: initialReviews, summary: initialSummary });
  }

  const reload = useCallback(async () => {
    try {
      const response = await fetch("/api/v1/bot-reviews");

      if (!response.ok) {
        return null;
      }

      const body = await response.json();
      setQueue(body);
      return body;
    } catch {
      return null;
    }
  }, []);

  // While contracts wait or are checked, the queue is read again; when it empties, the list too, for
  // the last opinions
  useEffect(() => {
    if (!active) {
      return undefined;
    }

    let stopped = false;
    const timer = setInterval(async () => {
      const body = await reload();

      if (!stopped && body && !body.reviews.some(isActive)) {
        router.replace(router.asPath, undefined, { scroll: false });
      }
    }, POLL_MS);

    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [active, reload, router]);

  function toggle(code) {
    setSelected((codes) =>
      codes.includes(code)
        ? codes.filter((other) => other !== code)
        : [...codes, code],
    );
  }

  const shownCodes = shown.map(({ source_code: code }) => code);
  const allShownSelected =
    shownCodes.length > 0 &&
    shownCodes.every((code) => selected.includes(code));

  function toggleShown() {
    setSelected((codes) =>
      allShownSelected
        ? codes.filter((code) => !shownCodes.includes(code))
        : [...new Set([...codes, ...shownCodes])],
    );
  }

  async function send() {
    setSending(true);
    setNotice(null);

    try {
      const response = await fetch("/api/v1/bot-reviews", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source_codes: selected }),
      });
      const body = await response.json();

      if (!response.ok) {
        setNotice({ tone: "critical", text: `${body.message} ${body.action}` });
        return;
      }

      setSelected([]);
      setNotice({ tone: "success", text: sentText(body) });
      await reload();
    } catch {
      setNotice({
        tone: "critical",
        text: "Não deu para falar com o Terene. Confira a internet e tente de novo.",
      });
    } finally {
      setSending(false);
    }
  }

  function judged(reviewId, feedback) {
    setQueue((current) => ({
      ...current,
      reviews: current.reviews.map((item) =>
        item.review_id === reviewId ? { ...item, feedback } : item,
      ),
    }));
  }

  const tooMany = selected.length > maxPerRequest;

  return (
    <>
      <Head>
        <title>Terene · Bot de conferência</title>
      </Head>
      <main className={`${layout.page} ${layout.wide}`}>
        <AccountBar user={user} />
        <header className={layout.header}>
          <div>
            <p className={layout.back}>
              <Link href="/">Conferência de contratos</Link>
            </p>
            <h1 className={layout.title}>Bot de conferência</h1>
            {list?.latestReading && !seesNoCity && queue.summary && (
              <p className={layout.position}>
                {describe(queue.summary, nightly)}
              </p>
            )}
          </div>
        </header>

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
            {WORKER_WARNINGS[workerState] && (
              <Notice tone="warning">{WORKER_WARNINGS[workerState]}</Notice>
            )}
            {notice && <Notice tone={notice.tone}>{notice.text}</Notice>}
            <div className={styles.columns}>
              <section className={styles.picker} aria-labelledby="pick-title">
                <div className={report.filters}>
                  <PlaceFilters
                    data={list}
                    hrefFor={(place) =>
                      hrefFor({
                        ...place,
                        status: list.status,
                        verdict: list.verdict,
                      })
                    }
                  />
                  <StatusFilter list={list} />
                  <VerdictFilter list={list} />
                </div>
                <div className={contracts.listHeader}>
                  <h2 id="pick-title" className={contracts.listTitle}>
                    Escolher contratos
                    <span className={contracts.listCount}>
                      {countOf(shown.length, "contrato", "contratos")}
                    </span>
                  </h2>
                  <input
                    type="search"
                    className={contracts.search}
                    aria-label="Buscar na lista"
                    placeholder="QD, LT, corretor ou atendente"
                    value={search}
                    onChange={(event) => setSearch(event.target.value)}
                  />
                </div>
                {canSend && (
                  <div className={styles.toolbar}>
                    <span className={styles.selectionCount}>
                      {countOf(selected.length, "selecionado", "selecionados")}
                    </span>
                    <button
                      type="button"
                      className={layout.button}
                      onClick={send}
                      disabled={selected.length === 0 || tooMany || sending}
                    >
                      {sending ? "Mandando…" : "Conferir agora"}
                    </button>
                  </div>
                )}
                {tooMany && (
                  <p className={styles.hint}>
                    {`Mande no máximo ${maxPerRequest} contratos de cada vez.`}
                  </p>
                )}
                <PickTable
                  list={list}
                  shown={shown}
                  canSend={canSend}
                  selected={selected}
                  allShownSelected={allShownSelected}
                  onToggle={toggle}
                  onToggleShown={toggleShown}
                />
              </section>
              <Queue
                reviews={queue.reviews}
                summary={queue.summary}
                canJudge={canJudge}
                onJudged={judged}
              />
            </div>
          </>
        )}
      </main>
    </>
  );
}

function StatusFilter({ list }) {
  return (
    <ChipRow
      label="Status"
      items={[
        { key: ALL, label: "Em andamento", value: null },
        ...reviewRules.statuses
          .filter((id) => list.status_counts[id] > 0 || list.status === id)
          .map((id) => ({
            key: id,
            label: contractStatus.find(id).label,
            color: contractStatus.find(id).color,
            value: id,
          })),
      ].map((item) => ({
        key: item.key,
        label: item.label,
        color: item.color,
        count: list.status_counts[item.key],
        href: hrefFor({
          city: list.city,
          development: list.development,
          status: item.value,
          verdict: list.verdict,
        }),
        current: list.status === item.value,
      }))}
    />
  );
}

function VerdictFilter({ list }) {
  return (
    <ChipRow
      label="Último parecer"
      items={[
        { key: ALL, label: "Todos" },
        ...reviewRules.verdicts.map((verdict) => ({
          key: verdict.id,
          label: verdict.label,
          color: verdict.color,
        })),
      ].map((item) => ({
        ...item,
        count: list.verdict_counts[item.key],
        href: hrefFor({
          city: list.city,
          development: list.development,
          status: list.status,
          verdict: item.key,
        }),
        current: list.verdict === item.key,
      }))}
    />
  );
}

function PickTable({
  list,
  shown,
  canSend,
  selected,
  allShownSelected,
  onToggle,
  onToggleShown,
}) {
  if (shown.length === 0) {
    return <p className={contracts.listEmpty}>Nenhum contrato neste filtro.</p>;
  }

  const showCity = list.city === null && list.cities.length > 1;
  const showDevelopment = list.development === null;

  return (
    <div className={contracts.tableScroll}>
      <table className={contracts.table}>
        <thead>
          <tr>
            {canSend && (
              <th scope="col" className={styles.checkCell}>
                <label className={styles.checkLabel}>
                  <input
                    type="checkbox"
                    checked={allShownSelected}
                    onChange={onToggleShown}
                    aria-label="Selecionar todos os da lista"
                  />
                </label>
              </th>
            )}
            <th scope="col" className={contracts.unit}>
              Código
            </th>
            <th scope="col" className={contracts.unit}>
              Identificador
            </th>
            <th scope="col">Corretor</th>
            <th scope="col">Atendente</th>
            <th scope="col">Status</th>
            <th scope="col">Último parecer</th>
          </tr>
        </thead>
        <tbody>
          {shown.map((item) => (
            <tr key={item.source_code}>
              {canSend && (
                <td className={styles.checkCell}>
                  <label className={styles.checkLabel}>
                    <input
                      type="checkbox"
                      checked={selected.includes(item.source_code)}
                      onChange={() => onToggle(item.source_code)}
                      aria-label={`Selecionar ${unitOf(item)}`}
                    />
                  </label>
                </td>
              )}
              <td className={contracts.unit}>{item.source_code}</td>
              <td>
                <span className={contracts.unit}>{unitOf(item)}</span>
                {(showCity || showDevelopment) && (
                  <span className={styles.place}>
                    {[
                      showCity && item.city,
                      showDevelopment && item.development,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                )}
              </td>
              <td>{item.broker ?? "–"}</td>
              <td>{item.reviewer ?? "–"}</td>
              <td>{contractStatus.find(item.status).label}</td>
              <td>
                <Verdict id={item.verdict} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// The contracts sent to the bot: waiting, being checked, and the ones checked in the last days with the
// opinion it gave
function Queue({ reviews, summary, canJudge, onJudged }) {
  return (
    <section className={styles.queue} aria-labelledby="queue-title">
      <div className={styles.queueHeader}>
        <h2 id="queue-title" className={styles.queueTitle}>
          Fila do bot
        </h2>
        {summary && (
          <span className={styles.queueCount}>
            {`${formatInteger(summary.running)} conferindo · ${formatInteger(summary.queued)} na fila`}
          </span>
        )}
      </div>
      {reviews.length === 0 ? (
        <p className={styles.empty}>
          Nenhum contrato mandado para o bot nos últimos 7 dias.
        </p>
      ) : (
        <ul className={styles.items}>
          {reviews.map((item) => (
            <QueueItem
              key={item.id}
              item={item}
              canJudge={canJudge}
              onJudged={onJudged}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

function QueueItem({ item, canJudge, onJudged }) {
  const [disagreeing, setDisagreeing] = useState(false);
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState(null);

  async function judge(agrees, text = null) {
    setSaving(true);
    setFailure(null);

    try {
      const response = await fetch(
        `/api/v1/reviews/${item.review_id}/feedback`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ agrees, note: text }),
        },
      );
      const body = await response.json();

      if (!response.ok) {
        setFailure(`${body.message} ${body.action}`);
        return;
      }

      onJudged(item.review_id, { agrees: body.agrees, note: body.note });
      setDisagreeing(false);
      setNote("");
    } catch {
      setFailure("Não deu para falar com o Terene. Tente de novo.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <li className={styles.item}>
      <div className={styles.itemHead}>
        <span className={styles.unit}>{unitOf(item)}</span>
        <span className={styles.muted}>{timeOf(item)}</span>
      </div>
      <State item={item} />
      {item.status === "done" && item.reasons?.length > 0 && (
        <ul className={styles.reasons}>
          {item.reasons.map((reason) => (
            <li key={reviewRules.keyOf(reason)}>
              {reviewRules.describe(reason)}
            </li>
          ))}
        </ul>
      )}
      {item.status === "done" && item.status_before !== item.status_after && (
        <span className={styles.muted}>
          {`Mudou de ${contractStatus.find(item.status_before).label} para ${contractStatus.find(item.status_after).label}`}
        </span>
      )}
      {item.error && (
        <span
          className={item.status === "failed" ? styles.error : styles.muted}
        >
          {[item.error.message, item.error.action].filter(Boolean).join(" ")}
        </span>
      )}
      {item.status === "done" && item.review_id && canJudge && (
        <Feedback
          item={item}
          disagreeing={disagreeing}
          note={note}
          saving={saving}
          onAgree={() => judge(true)}
          onDisagree={() => setDisagreeing(true)}
          onNote={setNote}
          onSend={() => judge(false, note)}
          onCancel={() => setDisagreeing(false)}
        />
      )}
      {failure && <span className={styles.error}>{failure}</span>}
    </li>
  );
}

function State({ item }) {
  if (item.status === "queued") {
    return <Dot color="#9ba6a2" label="Na fila" />;
  }

  if (item.status === "running") {
    return <Dot color="#257de0" label="Conferindo" />;
  }

  if (item.status === "failed") {
    return <Dot color="#dc3c3d" label="Não deu para conferir" />;
  }

  if (item.verdict === null) {
    return (
      <Dot
        color="#9ba6a2"
        label={`Saiu dos em andamento: ${contractStatus.find(item.status_after).label}`}
      />
    );
  }

  const verdict = reviewRules.findVerdict(item.verdict);

  return <Dot color={verdict.color} label={verdict.label} strong />;
}

function Feedback({
  item,
  disagreeing,
  note,
  saving,
  onAgree,
  onDisagree,
  onNote,
  onSend,
  onCancel,
}) {
  if (disagreeing) {
    const field = `note-${item.id}`;

    return (
      <div className={styles.noteForm}>
        <label htmlFor={field} className={styles.muted}>
          O que o bot errou? (opcional)
        </label>
        <input
          id={field}
          className={styles.noteInput}
          value={note}
          maxLength={300}
          onChange={(event) => onNote(event.target.value)}
        />
        <div className={styles.feedback}>
          <button
            type="button"
            className={styles.feedbackButton}
            onClick={onSend}
            disabled={saving}
          >
            Enviar
          </button>
          <button
            type="button"
            className={styles.feedbackButton}
            onClick={onCancel}
            disabled={saving}
          >
            Cancelar
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className={styles.feedback}>
      {item.feedback && (
        <span className={styles.muted}>
          {item.feedback.agrees
            ? "Você concordou."
            : `Você discordou${item.feedback.note ? `: ${item.feedback.note}` : "."}`}
        </span>
      )}
      <button
        type="button"
        className={styles.feedbackButton}
        onClick={onAgree}
        disabled={saving}
        aria-pressed={item.feedback?.agrees === true}
      >
        Concordo
      </button>
      <button
        type="button"
        className={styles.feedbackButton}
        onClick={onDisagree}
        disabled={saving}
        aria-pressed={item.feedback?.agrees === false}
      >
        Discordo
      </button>
    </div>
  );
}

function Verdict({ id }) {
  const verdict = reviewRules.findVerdict(id);

  return <Dot color={verdict.color} label={verdict.label} />;
}

function Dot({ color, label, strong = false }) {
  return (
    <span className={strong ? styles.state : styles.verdict}>
      <span
        className={styles.dot}
        style={{ backgroundColor: color }}
        aria-hidden="true"
      />
      {strong ? <strong>{label}</strong> : label}
    </span>
  );
}

// "3 na fila · 962 conferidos hoje · rodada às 3h · Haiku 5.5, US$ 0,55 no mês": the numbers of the
// bot in one line, under the title, so the list and the queue stand out
function describe(summary, nightly) {
  const { vision } = summary;
  const cost =
    vision.cost_this_month === null
      ? null
      : `US$ ${vision.cost_this_month.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} no mês`;

  return [
    `${formatInteger(summary.queued + summary.running)} na fila`,
    `${formatInteger(summary.done_today + summary.audited_today)} conferidos hoje`,
    nightly
      ? `rodada às ${nightlyTime(nightly)}`
      : "rodada da madrugada desligada",
    vision.label && [vision.label, cost].filter(Boolean).join(", "),
  ]
    .filter(Boolean)
    .join(" · ");
}

// "3h" or "2h30" from the schedule "0 3 * * *"
function nightlyTime(nightly) {
  const daily = /^(\d{1,2}) (\d{1,2}) \* \* \*$/.exec(nightly.cron.trim());

  if (!daily) {
    return nightly.cron;
  }

  const minute = Number(daily[1]);

  return `${Number(daily[2])}h${minute > 0 ? String(minute).padStart(2, "0") : ""}`;
}

function sentText({ queued, already }) {
  const sent =
    queued === 1
      ? "1 contrato foi para a fila do bot."
      : `${formatInteger(queued)} contratos foram para a fila do bot.`;
  const waiting =
    already === 0
      ? ""
      : already === 1
        ? " 1 já estava na fila."
        : ` ${formatInteger(already)} já estavam na fila.`;

  return queued === 0 ? waiting.trim() : `${sent}${waiting}`;
}

function timeOf(item) {
  if (item.finished_at) {
    return `às ${formatMoment(item.finished_at).split(" às ")[1]}`;
  }

  return `pedido às ${formatMoment(item.created_at).split(" às ")[1]}`;
}

function isActive(item) {
  return item.status === "queued" || item.status === "running";
}

function unitOf(item) {
  return item.block !== null
    ? `QD ${item.block} LT ${item.lot}`
    : item.identifier;
}

function hrefFor({
  city = null,
  development = null,
  status: wanted = null,
  verdict = ALL,
}) {
  const query = new URLSearchParams(
    Object.entries({
      cidade: city,
      empreendimento: development,
      status: wanted,
      parecer: verdict === ALL ? null : verdict,
    }).filter(([, value]) => value),
  ).toString();

  return query ? `/bot?${query}` : "/bot";
}

function single(value) {
  return (Array.isArray(value) ? value[0] : value) || undefined;
}
