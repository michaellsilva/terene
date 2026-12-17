import Head from "next/head";
import Link from "next/link";
import { useId, useState } from "react";
import {
  ActiveState,
  isActive,
  queueText,
  sendToBot,
  unitOf,
  useBotQueue,
  WorkerWarning,
} from "#components/bot-queue.js";
import BotHeader, { nightlyText } from "#components/bot-tabs.js";
import ForbiddenPage from "#components/forbidden-page.js";
import {
  countOf,
  formatDate,
  formatDayKey,
  formatDollars,
  formatInteger,
  formatMoment,
  formatName,
  formatShare,
} from "#components/format.js";
import NoCities from "#components/no-cities.js";
import { Notice } from "#components/notice.js";
import { Cards, Legend, StackedBar } from "#components/report-parts.js";
import PlacePickers from "#components/place-pickers.js";
import TopBar from "#components/top-bar.js";
import controller from "#infra/controller.js";
import { ServiceError } from "#infra/errors.js";
import authorization from "#models/authorization.js";
import botDashboard from "#models/bot-dashboard.js";
import botReview from "#models/bot-review.js";
import reviewRules from "#models/review-rules.js";
import review from "#models/review.js";
import styles from "../../styles/bot-dashboard.module.css";
import layout from "../../styles/layout.module.css";
import report from "../../styles/report.module.css";

// The "Painel" tab, the first one of the review bot's page (components/bot-tabs.js): how the bot is
// doing in a few numbers, the contracts someone can act on now by its opinion, what the ones with a
// pendência lack and whose they are, and what the bot cannot tell, which can be sent to it from here.
// For administrators while the opinions are measured.
const QUEUE_SIZE = 5;

export const getServerSideProps = controller.guardPage(
  "read:audit",
  loadProps,
  { dashboard: null },
);

async function loadProps({ query }, user) {
  try {
    const place = {
      user,
      city: single(query.cidade),
      development: single(query.empreendimento),
    };
    const opinions = review.listLatest({
      ...place,
      verdict: reviewRules.allVerdicts,
    });
    const [dashboard, reviews, overview] = await Promise.all([
      botDashboard.summarize({ ...place, opinions }),
      botReview.listRecent(user),
      botReview.overview({ ...place, opinions }),
    ]);

    return {
      props: {
        dashboard,
        reviews: reviews.filter(isActive),
        overview,
        maxPerRequest: botReview.maxPerRequest,
        databaseError: null,
      },
    };
  } catch (error) {
    if (!(error instanceof ServiceError)) {
      throw error;
    }

    return {
      props: {
        dashboard: null,
        databaseError: { message: error.message, action: error.action },
      },
    };
  }
}

export default function DashboardPage(props) {
  if (props.forbidden) {
    return <ForbiddenPage user={props.user} title="Bot de conferência" />;
  }

  return <Dashboard {...props} />;
}

function Dashboard({
  user,
  dashboard,
  reviews,
  overview = null,
  maxPerRequest = 0,
  databaseError,
}) {
  const { queue, reload } = useBotQueue(reviews, overview?.summary);
  const [notice, setNotice] = useState(null);
  const seesNoCity = authorization.visibleCities(user)?.length === 0;
  const hasReading = Boolean(dashboard?.latestReading) && !seesNoCity;

  async function send(codes) {
    const { sent, notice: line } = await sendToBot(codes);
    setNotice(line);

    if (sent) {
      await reload();
    }
  }

  return (
    <>
      <Head>
        <title>Terene · Bot de conferência</title>
      </Head>
      <TopBar user={user} />
      <main className={`${layout.page} ${layout.wide}`}>
        <BotHeader
          current="dashboard"
          overview={hasReading ? overview : null}
          summary={queue.summary}
          position={
            hasReading
              ? `leitura de ${formatMoment(dashboard.latestReading.finished_at)} · ${nightlyText(overview.nightly)}`
              : null
          }
          place={dashboard}
          pickers={
            hasReading && <PlacePickers data={dashboard} hrefFor={placeHref} />
          }
        />

        {databaseError && (
          <Notice tone="critical">
            {`${databaseError.message} ${databaseError.action}`}
          </Notice>
        )}

        {dashboard && seesNoCity && <NoCities />}

        {dashboard && !seesNoCity && !dashboard.latestReading && (
          <div className={layout.empty}>
            <p>
              Nenhuma leitura concluída ainda. A leitura roda toda madrugada.
            </p>
          </div>
        )}

        {hasReading && (
          <>
            <WorkerWarning state={overview.worker_state} />
            {notice && <Notice tone={notice.tone}>{notice.text}</Notice>}
            <Cards cards={cardsOf(dashboard, queue.summary)} />
            <div className={styles.thirds}>
              <ContractList
                verdict="approve"
                list={dashboard.approve}
                place={dashboard}
                noteOf={(item) =>
                  item.reviewer && `atendente ${formatName(item.reviewer)}`
                }
              />
              <ContractList
                verdict="recheck"
                list={dashboard.recheck}
                place={dashboard}
              />
              <ContractList
                verdict="signature"
                list={dashboard.signature}
                place={dashboard}
              />
            </div>
            <div className={styles.twoAndOne}>
              <Brokers pendency={dashboard.pendency} place={dashboard} />
              <Lacks lacks={dashboard.pendency.lacks} />
            </div>
            <div className={styles.twoAndOne}>
              <Places dashboard={dashboard} />
              <Unknown
                unknown={dashboard.unknown}
                waiting={queue.reviews}
                maxPerRequest={maxPerRequest}
                onSend={
                  authorization.can(user, "create:bot_review") ? send : null
                }
              />
            </div>
            <div className={styles.twoAndOne}>
              <Days days={dashboard.days} filtered={isFiltered(dashboard)} />
              <Queue reviews={queue.reviews} summary={queue.summary} />
            </div>
          </>
        )}
      </main>
    </>
  );
}

// The numbers of the bot. What it checked and what the model cost are of all the cities, so they say it
// when the page shows one place.
function cardsOf(dashboard, summary) {
  const { approve, approve_outcome: outcome, answers, total } = dashboard;
  const { vision } = summary;
  const everywhere = isFiltered(dashboard) ? "todas as cidades" : null;

  return [
    {
      key: "approve",
      label: "Podem ser aprovados",
      value: approve.total,
      note: `de ${formatInteger(total)} em andamento`,
      color: reviewRules.findVerdict("approve").color,
      strong: true,
    },
    {
      key: "checked",
      label: "Conferidos hoje",
      value: summary.done_today + summary.audited_today,
      note: joined([
        `${formatInteger(summary.queued + summary.running)} na fila`,
        everywhere,
      ]),
    },
    {
      key: "wrong",
      label: "“Pode aprovar” errado",
      display: formatShare(outcome.wrong, outcome.decided),
      note:
        outcome.decided > 0
          ? `${formatInteger(outcome.wrong)} de ${formatInteger(outcome.decided)} já decididos`
          : "nenhum decidido ainda",
    },
    {
      key: "answers",
      label: "Concordam com o bot",
      display: formatShare(answers.agreed, answers.total),
      note:
        answers.total > 0
          ? `${formatInteger(answers.agreed)} de ${countOf(answers.total, "resposta", "respostas")}`
          : "nenhuma resposta ainda",
    },
    // No card when no model with vision was used this month
    vision.label && {
      key: "cost",
      label: "Modelo com visão no mês",
      display:
        vision.cost_this_month === null
          ? "–"
          : formatDollars(vision.cost_this_month),
      note: joined([
        countOf(vision.files_this_month, "arquivo", "arquivos"),
        vision.label,
        everywhere,
      ]),
    },
  ].filter(Boolean);
}

function Card({ title, color = null, total = null, detail = null, children }) {
  const id = useId();

  return (
    <section className={styles.card} aria-labelledby={id}>
      <div className={styles.cardHead}>
        <h2 id={id} className={styles.cardTitle}>
          {color && (
            <span
              className={report.dot}
              style={{ backgroundColor: color }}
              aria-hidden="true"
            />
          )}
          {title}
        </h2>
        {detail && <span className={styles.detail}>{detail}</span>}
        {total !== null && (
          <span className={styles.total}>{formatInteger(total)}</span>
        )}
      </div>
      {children}
    </section>
  );
}

// The contracts with one opinion sent first, each with its broker and why it is here; the rest is in the
// "Parecer" tab
function ContractList({ verdict: id, list, place, noteOf = briefly }) {
  const verdict = reviewRules.findVerdict(id);

  return (
    <Card title={verdict.label} color={verdict.color} total={list.total}>
      {list.total === 0 ? (
        <p className={styles.empty}>Nenhum contrato.</p>
      ) : (
        <>
          <ul className={styles.items}>
            {list.contracts.map((item) => (
              <li
                key={item.source_code}
                className={styles.item}
                title={`Enviado em ${formatDate(item.sent_at)}`}
              >
                <p className={styles.itemHead}>
                  <span className={styles.unit}>{unitOf(item)}</span>
                  {place.development === null && (
                    <span className={styles.muted}>{item.development}</span>
                  )}
                </p>
                <p className={styles.note}>
                  {joined([brokerOf(item.broker), noteOf(item)])}
                </p>
              </li>
            ))}
          </ul>
          <OpinionLink
            verdict={id}
            place={place}
            total={list.total}
            shown={list.contracts.length}
          />
        </>
      )}
    </Card>
  );
}

// "comprovante de endereço, contatos de referência", "falta o comprador"
function briefly({ reasons }) {
  return [...new Set(reasons.map(reviewRules.describeBriefly))].join(", ");
}

function OpinionLink({ verdict, place, total, shown }) {
  const query = new URLSearchParams(
    Object.entries({
      cidade: place.city,
      empreendimento: place.development,
      parecer: verdict === reviewRules.defaultVerdict ? null : verdict,
    }).filter(([, value]) => value),
  ).toString();

  return (
    <Link
      href={query ? `/bot/parecer?${query}` : "/bot/parecer"}
      className={`${layout.secondaryButton} ${styles.foot}`}
    >
      {total > shown ? `Ver os ${formatInteger(total)}` : "Abrir na lista"}
    </Link>
  );
}

// Whose the contracts to fix are, and what these lack the most
function Brokers({ pendency, place }) {
  const verdict = reviewRules.findVerdict("pendency");
  const max = pendency.brokers[0]?.total ?? 0;

  return (
    <Card
      title={`${verdict.label}, por corretor`}
      color={verdict.color}
      total={pendency.total}
    >
      {pendency.total === 0 ? (
        <p className={styles.empty}>Nenhum contrato.</p>
      ) : (
        <>
          <table className={styles.table}>
            <thead>
              <tr>
                <th scope="col">Corretor</th>
                <th scope="col">Contratos</th>
                <th scope="col">O que mais falta</th>
              </tr>
            </thead>
            <tbody>
              {pendency.brokers.map((broker) => (
                <tr key={broker.name ?? "none"}>
                  <td>{brokerOf(broker.name)}</td>
                  <td className={styles.barCell}>
                    <Bar count={broker.total} max={max} color={verdict.color} />
                  </td>
                  <td>{broker.lacks.join(", ")}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <OpinionLink
            verdict="pendency"
            place={place}
            total={pendency.total}
            shown={0}
          />
        </>
      )}
    </Card>
  );
}

// The contracts with a pendência by what they lack: a contract counts in each thing it lacks
function Lacks({ lacks }) {
  return (
    <Card title="O que mais falta" detail="contratos">
      {lacks.length === 0 ? (
        <p className={styles.empty}>Nada em aberto.</p>
      ) : (
        <ul className={styles.items}>
          {lacks.map((lack) => (
            <li key={lack.label} className={styles.lack}>
              <span>{lack.label}</span>
              <Bar
                count={lack.count}
                max={lacks[0].count}
                color={reviewRules.findVerdict("pendency").color}
              />
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function Places({ dashboard }) {
  const max = dashboard.places[0]?.total ?? 0;
  const segmentsOf = (verdicts) =>
    reviewRules.verdicts.map(({ id, label, color }) => ({
      key: id,
      label,
      color,
      count: verdicts[id],
    }));
  const all = Object.fromEntries(
    reviewRules.verdicts.map(({ id }) => [
      id,
      dashboard.places.reduce((sum, { verdicts }) => sum + verdicts[id], 0),
    ]),
  );

  return (
    <Card title="Parecer por empreendimento">
      {dashboard.places.length === 0 ? (
        <p className={styles.empty}>Nenhum contrato em andamento.</p>
      ) : (
        <>
          <ul className={styles.places}>
            {dashboard.places.map((place) => (
              <li
                key={`${place.city} ${place.development}`}
                className={styles.place}
                title={place.city ?? undefined}
              >
                <span>{place.development}</span>
                <StackedBar
                  segments={segmentsOf(place.verdicts)}
                  max={max}
                  label={place.development}
                />
                <span className={styles.count}>
                  {formatInteger(place.total)}
                </span>
              </li>
            ))}
          </ul>
          <Legend items={segmentsOf(all)} />
        </>
      )}
    </Card>
  );
}

// What the bot cannot tell and why. The contracts can be sent to it, at most maxPerRequest at a time, with
// a second click to confirm: each one is read again in the source system.
function Unknown({ unknown, waiting, maxPerRequest, onSend }) {
  const [confirming, setConfirming] = useState(false);
  const [sending, setSending] = useState(false);
  const verdict = reviewRules.findVerdict("unknown");
  const queued = new Set(waiting.map((item) => item.source_code));
  const codes = unknown.source_codes
    .filter((code) => !queued.has(code))
    .slice(0, maxPerRequest);

  async function send() {
    setSending(true);
    await onSend(codes);
    setSending(false);
    setConfirming(false);
  }

  return (
    <Card title={verdict.label} color={verdict.color} total={unknown.total}>
      {unknown.total === 0 ? (
        <p className={styles.empty}>Nenhum contrato.</p>
      ) : (
        <ul className={styles.items}>
          {unknown.reasons.map((reason) => (
            <li key={reason.label} className={styles.reason}>
              <span>{reason.label}</span>
              <span className={styles.count}>
                {formatInteger(reason.count)}
              </span>
            </li>
          ))}
        </ul>
      )}
      {onSend && codes.length > 0 && !confirming && (
        <button
          type="button"
          className={`${layout.button} ${styles.foot}`}
          onClick={() => setConfirming(true)}
        >
          {codes.length === 1
            ? "Conferir 1 agora"
            : codes.length < unknown.total
              ? `Conferir ${formatInteger(codes.length)} agora`
              : `Conferir os ${formatInteger(codes.length)} agora`}
        </button>
      )}
      {confirming && codes.length > 0 && (
        <div className={styles.foot}>
          <p className={styles.question}>
            {`O bot vai ler ${countOf(codes.length, "contrato", "contratos")} no sistema de origem.`}
          </p>
          <div className={styles.buttons}>
            <button
              type="button"
              className={layout.button}
              onClick={send}
              disabled={sending}
            >
              {sending ? "Mandando…" : "Mandar para a fila"}
            </button>
            <button
              type="button"
              className={layout.secondaryButton}
              onClick={() => setConfirming(false)}
              disabled={sending}
            >
              Cancelar
            </button>
          </div>
        </div>
      )}
    </Card>
  );
}

// A column per day, today's in full color
function Days({ days, filtered }) {
  const max = Math.max(...days.map(({ count }) => count));

  return (
    <Card
      title="Contratos conferidos por dia"
      detail={filtered ? "todas as cidades" : null}
    >
      <ol className={styles.days}>
        {days.map(({ day, count }, index) => (
          <li key={day} className={styles.day}>
            <span className={styles.count}>{formatInteger(count)}</span>
            <span
              className={
                index === days.length - 1 ? styles.today : styles.column
              }
              style={{ height: `${max > 0 ? (count / max) * 96 : 0}px` }}
              aria-hidden="true"
            />
            <span className={styles.dayLabel}>{formatDayKey(day)}</span>
          </li>
        ))}
      </ol>
    </Card>
  );
}

function Queue({ reviews, summary }) {
  const active = reviews.filter(isActive);

  return (
    <Card title="Fila do bot" detail={queueText(summary)}>
      {active.length === 0 ? (
        <p className={styles.empty}>Nenhum contrato esperando.</p>
      ) : (
        <ul className={styles.items}>
          {active.slice(0, QUEUE_SIZE).map((item) => (
            <li key={item.id} className={styles.reason}>
              <span className={styles.unit}>{unitOf(item)}</span>
              <ActiveState item={item} />
            </li>
          ))}
        </ul>
      )}
      <Link
        href="/bot/conferir"
        className={`${layout.secondaryButton} ${styles.foot}`}
      >
        Abrir a fila
      </Link>
    </Card>
  );
}

function Bar({ count, max, color }) {
  return (
    <span className={styles.barLine}>
      <span
        className={styles.bar}
        style={{
          width: `calc((100% - 32px) * ${count / max})`,
          backgroundColor: color,
        }}
        aria-hidden="true"
      />
      <span className={styles.count}>{formatInteger(count)}</span>
    </span>
  );
}

function brokerOf(name) {
  return formatName(name) ?? "Sem corretor";
}

function isFiltered({ city, development }) {
  return city !== null || development !== null;
}

function joined(parts) {
  return parts.filter(Boolean).join(" · ");
}

function placeHref({ city = null, development = null }) {
  const query = new URLSearchParams(
    Object.entries({ cidade: city, empreendimento: development }).filter(
      ([, value]) => value,
    ),
  ).toString();

  return query ? `/bot?${query}` : "/bot";
}

function single(value) {
  return (Array.isArray(value) ? value[0] : value) || undefined;
}
