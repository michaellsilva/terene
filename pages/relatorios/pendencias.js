import Head from "next/head";
import BrokerSheets, {
  PrintBrokerButton,
  usePrintBroker,
} from "#components/broker-sheets.js";
import ForbiddenPage from "#components/forbidden-page.js";
import {
  countOf,
  formatAge,
  formatDate,
  formatInteger,
  formatMoment,
  formatName,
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
  positionOf,
  ReportTabs,
  StackedBar,
} from "#components/report-parts.js";
import PlacePickers from "#components/place-pickers.js";
import TopBar from "#components/top-bar.js";
import controller from "#infra/controller.js";
import { ServiceError } from "#infra/errors.js";
import authorization from "#models/authorization.js";
import pendencyKind from "#models/pendency-kind.js";
import report from "#models/report.js";
import layout from "../../styles/layout.module.css";
import styles from "../../styles/report.module.css";

// The "Pendências por corretor" tab of the reports (ReportTabs, components/report-parts.js): the
// contracts with a pendência per broker: what each one waits for (a fix in the registration or a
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
    return <ForbiddenPage user={user} title="Relatórios" />;
  }

  return <PendenciesContent user={user} {...props} />;
}

function PendenciesContent({ user, pendencies, databaseError }) {
  const seesNoCity = authorization.visibleCities(user)?.length === 0;
  const showReviewer = authorization.canSeeReviewers(user);
  const hasData = pendencies?.reading && pendencies.total > 0 && !seesNoCity;
  // "Baixar PDF do corretor"
  const { printing, printBroker, className } = usePrintBroker((broker) =>
    documentTitle(pendencies, broker),
  );

  return (
    <>
      <Head>
        <title>{documentTitle(pendencies, printing)}</title>
      </Head>
      <TopBar user={user} />
      <main className={`${layout.page} ${layout.wide} ${className}`}>
        <ReportTabs
          current="pendencies"
          position={
            pendencies?.reading && !seesNoCity
              ? positionOf(pendencies.reading)
              : null
          }
          place={pendencies}
          pickers={
            pendencies?.reading &&
            !seesNoCity && <PlacePickers data={pendencies} hrefFor={hrefFor} />
          }
          line={pendencies && !seesNoCity ? describe(pendencies) : null}
          action={
            hasData && (
              <ExportButtons
                imageHref={imageHrefFor("pendencies", {
                  city: pendencies.city,
                  development: pendencies.development,
                })}
              />
            )
          }
        />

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

            <Brokers
              pendencies={pendencies}
              showReviewer={showReviewer}
              onPrint={printBroker}
            />

            <p className={styles.footnote}>
              {`Fonte: leitura de ${formatMoment(pendencies.reading.finished_at)}.`}
            </p>

            <PrintedSheets
              pendencies={pendencies}
              showReviewer={showReviewer}
              only={printing}
            />
          </>
        )}
      </main>
    </>
  );
}

function Brokers({ pendencies, showReviewer, onPrint }) {
  const largest = Math.max(...pendencies.brokers.map(({ total }) => total));
  const kinds = pendencyKind.list.filter(
    (kind) => pendencies.kinds[kind.id] > 0,
  );
  const columns = { ...columnsOf(pendencies), reviewer: showReviewer };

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
                  {formatName(broker.name) ?? "Sem corretor"}
                </span>
                <span className={styles.brokerTotal}>
                  {formatInteger(broker.total)}
                </span>
                <span>
                  <StackedBar
                    label={formatName(broker.name) ?? "Sem corretor"}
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
                <PrintBrokerButton onClick={() => onPrint(broker)} />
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

// Development gets a column only when there is more than one. The status does not: Com pendência
// and Aprovado com pendência are the same to whoever chases the pendência.
function columnsOf(pendencies) {
  return {
    development:
      pendencies.development === null && pendencies.developments.length > 1,
  };
}

// A broker's contracts, from the one open the longest; on a phone each one is a card, like in Contratos
function BrokerContracts({ broker, columns }) {
  return (
    <div className={styles.tableScroll}>
      <table className={`${styles.table} ${styles.contracts}`}>
        <thead>
          <tr>
            <th scope="col">Código</th>
            {columns.development && <th scope="col">Empreendimento</th>}
            <th scope="col">Identificador</th>
            {columns.reviewer && <th scope="col">Atendente</th>}
            <th scope="col">Aberta há</th>
            <th scope="col">Pendência</th>
          </tr>
        </thead>
        <tbody>
          {broker.contracts.map((row) => (
            <tr key={row.source_code}>
              <td className={styles.rowCode}>{row.source_code}</td>
              {columns.development && (
                <td className={styles.rowDevelopment}>{row.development}</td>
              )}
              <td className={`${styles.age} ${styles.rowUnit}`}>
                {row.identifier}
              </td>
              {columns.reviewer && (
                <td
                  className={`${styles.rowReviewer} ${row.reviewer ? "" : styles.rowNobody}`}
                >
                  {formatName(row.reviewer) ?? "–"}
                </td>
              )}
              <td
                className={`${styles.age} ${styles.rowAge} ${row.open_days === null ? styles.rowNobody : ""}`}
              >
                {ageOf(row.open_days)}
              </td>
              <td className={styles.rowLast}>
                <PendencyCell pendency={row.pendency} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// The PDF's sheet per broker, with the items that "ver itens" opens on the screen
function PrintedSheets({ pendencies, showReviewer, only }) {
  const kinds = pendencyKind.list.filter(
    (kind) => pendencies.kinds[kind.id] > 0,
  );

  return (
    <BrokerSheets
      city={pendencies.city ?? "Todas as cidades"}
      report={[
        "Pendências por corretor",
        pendencies.development,
        `posição de ${formatMoment(pendencies.reading.finished_at)}`,
      ]
        .filter(Boolean)
        .join(" · ")}
      brokers={pendencies.brokers}
      only={only}
      showReviewer={showReviewer}
      factsOf={(broker) => [
        countOf(broker.total, "contrato", "contratos"),
        broker.oldest_days !== null &&
          `mais antiga ${broker.oldest_days === 0 ? "de hoje" : `há ${formatAge(broker.oldest_days)}`}`,
      ]}
      tallyOf={(broker) =>
        kinds.map((kind) => ({
          key: kind.id,
          label: kind.label,
          color: kind.color,
          count: broker.kinds[kind.id],
        }))
      }
      columns={[
        {
          key: "age",
          label: "Aberta há",
          width: "9%",
          nowrap: true,
          cell: (row) => ageOf(row.open_days),
        },
        {
          key: "pendency",
          label: "Pendência",
          cell: (row) => <PendencyCell pendency={row.pendency} expanded />,
        },
      ]}
    />
  );
}

function ageOf(days) {
  return days === null ? "–" : formatAge(days);
}

// "Cidade Alfa · 137 contratos de 41 corretores"; the time of the reading is under the title
function describe(pendencies) {
  if (!pendencies.reading) {
    return "Nenhuma leitura concluída ainda.";
  }

  const named = pendencies.brokers.filter(({ name }) => name !== null).length;

  return [
    placeOf(pendencies),
    `${countOf(pendencies.total, "contrato", "contratos")} de ${countOf(named, "corretor", "corretores")}`,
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
    broker && (formatName(broker.name) ?? "Sem corretor"),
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

  return query ? `/relatorios/pendencias?${query}` : "/relatorios/pendencias";
}

function single(value) {
  return (Array.isArray(value) ? value[0] : value) || undefined;
}
