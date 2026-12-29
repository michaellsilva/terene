import Head from "next/head";
import { useRouter } from "next/router";
import { useEffect, useRef } from "react";
import ChipRow from "#components/chip-row.js";
import ForbiddenPage from "#components/forbidden-page.js";
import { countOf, formatName, formatTime } from "#components/format.js";
import NoCities from "#components/no-cities.js";
import { Notice } from "#components/notice.js";
import PlacePickers from "#components/place-pickers.js";
import { ExportButtons } from "#components/report-parts.js";
import TopBar from "#components/top-bar.js";
import controller from "#infra/controller.js";
import { ServiceError, ValidationError } from "#infra/errors.js";
import actionLog from "#models/action-log.js";
import authorization from "#models/authorization.js";
import botAttendanceRules from "#models/bot-attendance-rules.js";
import contractActionRules from "#models/contract-action-rules.js";
import contractStatus from "#models/contract-status.js";
import signatureStatus from "#models/signature-status.js";
import styles from "../styles/actions.module.css";
import layout from "../styles/layout.module.css";

// Where each action came from and how it ended, in the order of the filters
const ORIGINS = [
  { id: "menu", label: "Menu" },
  { id: "distribution", label: "Distribuição" },
  { id: "bot", label: "Bot" },
];
const OUTCOMES = [
  { id: "failed", label: "Falhou" },
  { id: "unconfirmed", label: "Não confirmada" },
  { id: "running", label: "Em andamento" },
  { id: "refused", label: "Recusada" },
  { id: "done", label: "Feita" },
];
// What a person has to check in the source system
const NEEDS_A_LOOK = new Set(["failed", "unconfirmed"]);
// The actions that are about the signatures
const SIGNATURE_KINDS = new Set([
  "collect_signature",
  "cancel_signature",
  "collect",
]);
// No action is older than the app
const FIRST_DAY = "2026-01-01";

// The "Ações" page: what the Terene asked the source system to change in one day (models/action-log.js),
// from a contract's menu, from a distribution and from the bot, the ones that failed or were not
// confirmed first. It only shows what happened; it prints as an A4 PDF.
export const getServerSideProps = controller.guardPage(
  "read:audit",
  loadProps,
  { log: null },
);

async function loadProps({ query }, user) {
  const place = {
    city: single(query.cidade),
    development: single(query.empreendimento),
  };

  try {
    const log = await actionLog.list({
      user,
      ...place,
      day: single(query.dia),
      origin: single(query.origem),
      outcome: single(query.resultado),
    });
    return { props: { log, databaseError: null } };
  } catch (error) {
    // A day or a filter typed by hand that does not exist goes back to today, in the same place
    if (error instanceof ValidationError) {
      return { redirect: { destination: hrefFor(place), permanent: false } };
    }

    if (!(error instanceof ServiceError)) {
      throw error;
    }

    return {
      props: {
        log: null,
        databaseError: { message: error.message, action: error.action },
      },
    };
  }
}

export default function Actions({ user, forbidden, ...props }) {
  if (forbidden) {
    return <ForbiddenPage user={user} title="Ações" />;
  }

  return <ActionsContent user={user} {...props} />;
}

function ActionsContent({ user, log, databaseError }) {
  const seesNoCity = authorization.visibleCities(user)?.length === 0;
  const shown = log !== null && !seesNoCity;

  return (
    <>
      <Head>
        <title>{documentTitle(log)}</title>
      </Head>
      <TopBar user={user} />
      <main className={`${layout.page} ${layout.wide}`}>
        <header className={styles.header}>
          <div className={styles.heading}>
            <h1 className={layout.title}>Ações</h1>
            {shown && <p className={layout.position}>{describe(log)}</p>}
          </div>
          {shown && (
            <PlacePickers
              data={log}
              hrefFor={({ city = null, development = null }) =>
                hrefFor({ ...filtersOf(log), city, development })
              }
            />
          )}
        </header>

        {databaseError && (
          <Notice tone="critical">
            {`${databaseError.message} ${databaseError.action}`}
          </Notice>
        )}

        {log && seesNoCity && <NoCities />}

        {shown && (
          <>
            <div className={`${styles.toolbar} ${styles.noPrint}`}>
              <DayField log={log} />
              {log.entries.length > 0 && <ExportButtons />}
            </div>
            {log.total > 0 && <Filters log={log} />}
            {log.entries.length === 0 ? (
              <div className={layout.empty}>
                <p>
                  {log.total === 0
                    ? "Nenhuma ação neste dia."
                    : "Nenhuma ação com estes filtros."}
                </p>
              </div>
            ) : (
              <Entries log={log} />
            )}
          </>
        )}
      </main>
    </>
  );
}

// The day goes in the address as soon as it is a whole one, and with Enter
function DayField({ log }) {
  const router = useRouter();
  const field = useRef(null);

  // Another day reached some other way, as with the browser's back button
  useEffect(() => {
    if (field.current && field.current.value !== log.day) {
      field.current.value = log.day;
    }
  }, [log.day]);

  function open(input) {
    if (input.value && input.validity.valid && input.value !== log.day) {
      router.push(hrefFor({ ...filtersOf(log), day: input.value }));
    }
  }

  return (
    <form
      className={styles.day}
      onSubmit={(event) => {
        event.preventDefault();
        open(field.current);
      }}
    >
      <label htmlFor="action-day">Dia</label>
      <input
        ref={field}
        id="action-day"
        type="date"
        defaultValue={log.day}
        min={FIRST_DAY}
        max={log.today}
        required
        onChange={(event) => open(event.target)}
      />
    </form>
  );
}

function Filters({ log }) {
  const filters = filtersOf(log);
  const itemsOf = (list, counts, chosen, name, everything) => [
    {
      key: "all",
      label: everything,
      count: Object.values(counts).reduce((sum, count) => sum + count, 0),
      href: hrefFor({ ...filters, [name]: null }),
      current: chosen === null,
    },
    ...list.map(({ id, label }) => ({
      key: id,
      label,
      count: counts[id],
      href: hrefFor({ ...filters, [name]: id }),
      current: chosen === id,
    })),
  ];

  return (
    <div className={`${styles.filters} ${styles.noPrint}`}>
      <ChipRow
        label="Origem"
        picker="phone"
        items={itemsOf(
          ORIGINS,
          log.origin_counts,
          log.origin,
          "origin",
          "Todas",
        )}
      />
      <ChipRow
        label="Resultado"
        picker="phone"
        items={itemsOf(
          OUTCOMES,
          log.outcome_counts,
          log.outcome,
          "outcome",
          "Todos",
        )}
      />
    </div>
  );
}

function Entries({ log }) {
  // A column the place chosen already says stays out
  const showCity = log.city === null && log.cities.length > 1;
  const showPlace =
    showCity || (log.development === null && log.developments.length > 1);

  return (
    <div className={styles.list}>
      <div className={styles.tableScroll}>
        <table className={styles.table}>
          <thead>
            <tr>
              <th scope="col">Hora</th>
              <th scope="col">Quem</th>
              <th scope="col">Origem</th>
              <th scope="col">Código</th>
              {showPlace && <th scope="col">Empreendimento</th>}
              <th scope="col">Identificador</th>
              <th scope="col">Ação</th>
              <th scope="col">Antes e depois</th>
              <th scope="col">Resultado</th>
            </tr>
          </thead>
          <tbody>
            {log.entries.map((entry) => (
              <Entry
                key={`${entry.origin} ${entry.id}`}
                entry={entry}
                showPlace={showPlace}
                showCity={showCity}
              />
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function Entry({ entry, showPlace, showCity }) {
  const needsLook = NEEDS_A_LOOK.has(entry.outcome);
  const status = changeOf(
    entry.status_before,
    entry.status_after,
    (id) => contractStatus.find(id).label,
  );
  const signature =
    SIGNATURE_KINDS.has(entry.kind) ||
    (entry.signature_before !== null &&
      entry.signature_after !== null &&
      entry.signature_before !== entry.signature_after)
      ? changeOf(
          entry.signature_before,
          entry.signature_after,
          (state) => signatureStatus.find(state).label,
        )
      : null;

  return (
    <tr
      className={
        needsLook ? `${styles.entry} ${styles.attention}` : styles.entry
      }
    >
      <td className={styles.time}>{formatTime(entry.at)}</td>
      <td
        className={
          entry.requested_by ? styles.who : `${styles.who} ${styles.nobody}`
        }
      >
        {entry.requested_by ?? "–"}
      </td>
      <td className={styles.origin}>
        {ORIGINS.find(({ id }) => id === entry.origin).label}
      </td>
      {/* The contract's code in the source system, to search for it there */}
      <td className={styles.code}>{entry.source_code}</td>
      {showPlace && (
        <td className={styles.place}>
          {entry.development}
          {showCity && entry.city && (
            <span className={styles.sub}>{entry.city}</span>
          )}
        </td>
      )}
      <td className={styles.unit}>{entry.identifier}</td>
      <td className={styles.action}>
        {labelOf(entry)}
        {entry.assignee && (
          <span
            className={styles.sub}
          >{`para ${formatName(entry.assignee)}`}</span>
        )}
      </td>
      <td
        className={
          status || signature
            ? styles.change
            : `${styles.change} ${styles.nothing}`
        }
      >
        {status ?? (signature ? null : "–")}
        {signature && (
          <span
            className={status ? styles.sub : undefined}
          >{`Assinatura: ${signature}`}</span>
        )}
      </td>
      <td className={styles.outcome}>
        <span className={`${styles.badge} ${styles[entry.outcome]}`}>
          {OUTCOMES.find(({ id }) => id === entry.outcome).label}
        </span>
        {entry.error && (
          <span className={styles.sub}>
            {/* What to do about it only where there is something to check */}
            {needsLook && entry.error.action
              ? `${entry.error.message} ${entry.error.action}`
              : entry.error.message}
          </span>
        )}
      </td>
    </tr>
  );
}

// "Aguardando conferência → Em conferência", one of them when only one is known or nothing changed, or
// null
function changeOf(before, after, labelFor) {
  if (before && after && before !== after) {
    return `${labelFor(before)} → ${labelFor(after)}`;
  }

  return (after ?? before) ? labelFor(after ?? before) : null;
}

// The words of the menu, or of the bot's step
function labelOf(entry) {
  const rules =
    entry.origin === "bot" ? botAttendanceRules : contractActionRules;

  return rules.find(entry.kind)?.label ?? entry.kind;
}

// "Cidade Alfa · 05/12/2026 · 12 ações · 2 para conferir": on paper it says the place and the day
function describe(log) {
  return [
    log.development ?? log.city ?? "Todas as cidades",
    formatDay(log.day),
    countOf(log.total, "ação", "ações"),
    log.needs_look > 0 && `${log.needs_look} para conferir`,
  ]
    .filter(Boolean)
    .join(" · ");
}

// The name the browser gives the PDF: "Ações · Cidade Alfa · 05-12-2026"
function documentTitle(log) {
  return [
    "Ações",
    log?.development ?? log?.city,
    log && formatDay(log.day).replaceAll("/", "-"),
  ]
    .filter(Boolean)
    .join(" · ");
}

// "05/12/2026", from a day as the model keeps it ("2026-12-05")
function formatDay(day) {
  return day.split("-").reverse().join("/");
}

// What goes along in every link of the page. Today stays out, so the link is of the day it is opened.
function filtersOf(log) {
  return {
    day: log.day === log.today ? null : log.day,
    city: log.city,
    development: log.development,
    origin: log.origin,
    outcome: log.outcome,
  };
}

function hrefFor({
  day = null,
  city = null,
  development = null,
  origin = null,
  outcome = null,
}) {
  const query = new URLSearchParams(
    Object.entries({
      dia: day,
      cidade: city,
      empreendimento: development,
      origem: origin,
      resultado: outcome,
    }).filter(([, value]) => value),
  ).toString();

  return query ? `/acoes?${query}` : "/acoes";
}

function single(value) {
  return (Array.isArray(value) ? value[0] : value) || undefined;
}
