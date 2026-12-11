import Head from "next/head";
import Link from "next/link";
import { useState } from "react";
import { flushSync } from "react-dom";
import AccountBar from "#components/account-bar.js";
import ForbiddenPage from "#components/forbidden-page.js";
import {
  countOf,
  formatAge,
  formatDate,
  formatInteger,
  formatMoment,
  formatShare,
} from "#components/format.js";
import NoCities from "#components/no-cities.js";
import { Notice } from "#components/notice.js";
import PendencyCell from "#components/pendency-cell.js";
import {
  Cards,
  ExportButtons,
  imageHrefFor,
  Legend,
  PlaceFilters,
  StackedBar,
} from "#components/report-parts.js";
import controller from "#infra/controller.js";
import { ServiceError } from "#infra/errors.js";
import authorization from "#models/authorization.js";
import contractStatus from "#models/contract-status.js";
import pendencyKind from "#models/pendency-kind.js";
import report from "#models/report.js";
import layout from "../styles/layout.module.css";
import styles from "../styles/report.module.css";

// The contracts with a pendência per broker: what each one waits for (a fix in the registration or a
// document, or only signatures) and how long it is open, so the team knows whom to chase first. Each
// broker opens to their contracts. It prints as an A4 PDF, the overview first and then each broker's
// contracts on a sheet of their own, so a supervisor prints one sheet per broker; "Baixar PDF do
// corretor", inside each broker, prints only their sheet. It also downloads as an image.
export const getServerSideProps = controller.guardPage(
  "read:contract",
  loadProps,
  { pendencies: null },
);

async function loadProps({ query }, user) {
  try {
    const pendencies = await report.pendencies({
      user,
      city: single(query.cidade),
      development: single(query.empreendimento),
    });
    return { props: { pendencies, databaseError: null } };
  } catch (error) {
    if (!(error instanceof ServiceError)) {
      throw error;
    }

    return {
      props: {
        pendencies: null,
        databaseError: { message: error.message, action: error.action },
      },
    };
  }
}

export default function Pendencies({ user, forbidden, ...props }) {
  if (forbidden) {
    return <ForbiddenPage user={user} title="Pendências por corretor" />;
  }

  return <PendenciesContent user={user} {...props} />;
}

function PendenciesContent({ user, pendencies, databaseError }) {
  const seesNoCity = authorization.visibleCities(user)?.length === 0;
  const hasData = pendencies?.reading && pendencies.total > 0 && !seesNoCity;
  // The broker whose sheet alone is being printed
  const [printing, setPrinting] = useState(null);

  // The print dialog with only the broker's sheet, the PDF named after them; once the dialog closes,
  // "Baixar PDF" prints every sheet again. The sheet is on the page and the name on the tab before
  // the dialog opens.
  function printBroker(broker) {
    window.addEventListener("afterprint", () => setPrinting(null), {
      once: true,
    });
    flushSync(() => setPrinting(broker));
    document.title = documentTitle(pendencies, broker);
    window.print();
  }

  return (
    <>
      <Head>
        <title>{documentTitle(pendencies, printing)}</title>
      </Head>
      <main
        className={`${layout.page} ${layout.wide} ${printing ? styles.printingOne : ""}`}
      >
        <AccountBar user={user} />
        <header className={layout.header}>
          <div>
            <p className={layout.back}>
              <Link href="/">Conferência de contratos</Link>
            </p>
            <h1 className={layout.title}>Pendências por corretor</h1>
            {pendencies && !seesNoCity && (
              <p className={layout.position}>{describe(pendencies)}</p>
            )}
          </div>
          {hasData && (
            <ExportButtons
              imageHref={imageHrefFor("pendencies", {
                city: pendencies.city,
                development: pendencies.development,
              })}
            />
          )}
        </header>

        {databaseError && (
          <Notice tone="critical">
            {`${databaseError.message} ${databaseError.action}`}
          </Notice>
        )}

        {pendencies && seesNoCity && <NoCities />}

        {pendencies && !seesNoCity && !hasData && (
          <div className={layout.empty}>
            <p>
              {pendencies.reading
                ? "Nenhum contrato com pendência na última leitura."
                : "Nenhuma leitura concluída ainda. A leitura roda toda madrugada."}
            </p>
          </div>
        )}

        {hasData && (
          <>
            <div className={`${styles.filters} ${styles.noPrint}`}>
              <PlaceFilters data={pendencies} hrefFor={hrefFor} />
            </div>

            <Cards
              cards={pendencyKind.list
                .filter(
                  (kind) => kind.id !== "unread" || pendencies.kinds.unread > 0,
                )
                .map((kind) => ({
                  key: kind.id,
                  label: kind.label,
                  value: pendencies.kinds[kind.id],
                  note: `${formatShare(pendencies.kinds[kind.id], pendencies.total)} · ${kind.hint}`,
                  color: kind.color,
                  strong: kind.id === "document",
                }))}
            />

            <Brokers pendencies={pendencies} onPrint={printBroker} />

            <p className={styles.footnote}>
              {`"Aberta há" conta os dias desde o pedido mais antigo ainda aberto no chat; os da conferência automática contam da última mensagem dela. Entram Com pendência e Aprovado com pendência. Fonte: leitura de ${formatMoment(pendencies.reading.finished_at)}.`}
            </p>

            <PrintedContracts pendencies={pendencies} only={printing} />
          </>
        )}
      </main>
    </>
  );
}

function Brokers({ pendencies, onPrint }) {
  const largest = Math.max(...pendencies.brokers.map(({ total }) => total));
  const kinds = pendencyKind.list.filter(
    (kind) => pendencies.kinds[kind.id] > 0,
  );
  const columns = columnsOf(pendencies);

  return (
    <section className={styles.section} aria-labelledby="brokers-title">
      <h2 id="brokers-title" className={styles.sectionTitle}>
        Por corretor
      </h2>
      <p className={`${styles.sectionNote} ${styles.noPrint}`}>
        Clique num corretor para ver os contratos dele, do aberto há mais tempo
        para o mais novo.
      </p>
      <div className={styles.brokerHead} aria-hidden="true">
        <span>Corretor</span>
        <span>Contratos</span>
        <span>O que falta</span>
        <span>Mais antiga</span>
      </div>
      <ul className={styles.brokers}>
        {pendencies.brokers.map((broker) => (
          <li key={broker.name ?? "nobody"}>
            <details className={styles.broker}>
              <summary className={styles.brokerRow}>
                <span className={styles.brokerName}>
                  {broker.name ?? "Sem corretor"}
                </span>
                <span className={styles.brokerTotal}>
                  {formatInteger(broker.total)}
                </span>
                <span>
                  <StackedBar
                    label={broker.name ?? "Sem corretor"}
                    max={largest}
                    segments={kinds.map((kind) => ({
                      key: kind.id,
                      label: kind.label,
                      color: kind.color,
                      count: broker.kinds[kind.id],
                    }))}
                  />
                </span>
                <span className={styles.age}>
                  {broker.oldest_days === null
                    ? "–"
                    : formatAge(broker.oldest_days)}
                </span>
              </summary>
              <div className={`${styles.brokerContracts} ${styles.noPrint}`}>
                <div className={styles.brokerActions}>
                  <button
                    type="button"
                    className={layout.secondaryButton}
                    onClick={() => onPrint(broker)}
                  >
                    Baixar PDF do corretor
                  </button>
                </div>
                <BrokerContracts broker={broker} columns={columns} />
              </div>
            </details>
          </li>
        ))}
      </ul>
      <div className={styles.footnote}>
        <Legend
          items={kinds.map((kind) => ({
            key: kind.id,
            label: kind.label,
            color: kind.color,
            count: pendencies.kinds[kind.id],
          }))}
        />
      </div>
    </section>
  );
}

// Development and status get a column only when there is more than one
function columnsOf(pendencies) {
  return {
    development:
      pendencies.development === null && pendencies.developments.length > 1,
    status: pendencies.statuses.length > 1,
  };
}

// A broker's contracts, from the one open the longest. On a sheet, the table has a heading, which the
// browser repeats on every sheet the table takes, the same column widths for every broker and the
// items that "ver itens" opens on the screen.
function BrokerContracts({ broker, columns, heading = null }) {
  const onSheet = heading !== null;

  return (
    <div className={styles.tableScroll}>
      <table
        className={`${styles.table} ${styles.contracts} ${onSheet ? styles.sheetTable : ""}`}
      >
        {onSheet && (
          <colgroup>
            <col className={styles.codeColumn} />
            {columns.development && (
              <col className={styles.developmentColumn} />
            )}
            <col className={styles.identifierColumn} />
            {columns.status && <col className={styles.statusColumn} />}
            <col className={styles.reviewerColumn} />
            <col className={styles.ageColumn} />
            <col />
          </colgroup>
        )}
        <thead>
          {onSheet && (
            <tr>
              <th
                colSpan={
                  5 + Number(columns.development) + Number(columns.status)
                }
                className={styles.sheetHeading}
              >
                {heading}
              </th>
            </tr>
          )}
          <tr>
            <th scope="col">Código</th>
            {columns.development && <th scope="col">Empreendimento</th>}
            <th scope="col">Identificador</th>
            {columns.status && <th scope="col">Status</th>}
            <th scope="col">Atendente</th>
            <th scope="col">Aberta há</th>
            <th scope="col">Pendência</th>
          </tr>
        </thead>
        <tbody>
          {broker.contracts.map((row) => (
            <tr key={row.source_code}>
              <td>{row.source_code}</td>
              {columns.development && <td>{row.development}</td>}
              <td className={styles.age}>{row.identifier}</td>
              {columns.status && (
                <td>{contractStatus.find(row.status).short}</td>
              )}
              <td>{row.reviewer ?? "–"}</td>
              <td className={styles.age}>
                {row.open_days === null ? "–" : formatAge(row.open_days)}
              </td>
              <td>
                <PendencyCell pendency={row.pendency} expanded={onSheet} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// Only in the PDF, after the overview: each broker on a sheet of their own, which says what report it
// comes from, so it makes sense printed alone. With only, just that broker's sheet.
function PrintedContracts({ pendencies, only = null }) {
  const columns = columnsOf(pendencies);
  const report = [
    "Pendências por corretor",
    placeOf(pendencies),
    `posição de ${formatMoment(pendencies.reading.finished_at)}`,
  ].join(" · ");

  return (
    <section className={styles.printOnly} aria-hidden="true">
      {pendencies.brokers
        .filter((broker) => only === null || broker.name === only.name)
        .map((broker) => (
          <div key={broker.name ?? "nobody"} className={styles.sheet}>
            <BrokerContracts
              broker={broker}
              columns={columns}
              heading={
                <>
                  <span className={styles.sheetReport}>{report}</span>
                  <span className={styles.brokerTitle}>
                    {broker.name ?? "Sem corretor"}{" "}
                    <span>
                      {`· ${countOf(broker.total, "contrato", "contratos")}${
                        broker.oldest_days === null
                          ? ""
                          : ` · mais antiga ${broker.oldest_days === 0 ? "de hoje" : `há ${formatAge(broker.oldest_days)}`}`
                      }`}
                    </span>
                  </span>
                </>
              }
            />
          </div>
        ))}
    </section>
  );
}

// "Cidade Alfa · 137 contratos de 41 corretores · posição de 06/12 às 14h22"
function describe(pendencies) {
  if (!pendencies.reading) {
    return "Nenhuma leitura concluída ainda.";
  }

  const named = pendencies.brokers.filter(({ name }) => name !== null).length;

  return [
    placeOf(pendencies),
    `${countOf(pendencies.total, "contrato", "contratos")} de ${countOf(named, "corretor", "corretores")}`,
    `posição de ${formatMoment(pendencies.reading.finished_at)}`,
  ].join(" · ");
}

// "Residencial Alfa", "Cidade Alfa" or "Todas as cidades"
function placeOf(pendencies) {
  return pendencies.development ?? pendencies.city ?? "Todas as cidades";
}

// The name the browser gives the PDF: "Pendências por corretor · Cidade Alfa · 06-12-2026", and for a
// broker's sheet alone "Pendências por corretor · Ana Corretora · Cidade Alfa · 06-12-2026"
function documentTitle(pendencies, broker = null) {
  return [
    "Pendências por corretor",
    broker && (broker.name ?? "Sem corretor"),
    pendencies?.development ?? pendencies?.city,
    pendencies?.reading &&
      formatDate(pendencies.reading.finished_at).replaceAll("/", "-"),
  ]
    .filter(Boolean)
    .join(" · ");
}

function hrefFor({ city = null, development = null }) {
  const query = new URLSearchParams(
    Object.entries({ cidade: city, empreendimento: development }).filter(
      ([, value]) => value,
    ),
  ).toString();

  return query ? `/pendencias?${query}` : "/pendencias";
}

function single(value) {
  return (Array.isArray(value) ? value[0] : value) || undefined;
}
