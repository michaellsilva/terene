import Head from "next/head";
import BrokerSheets, {
  PrintBrokerButton,
  usePrintBroker,
} from "#components/broker-sheets.js";
import ForbiddenPage from "#components/forbidden-page.js";
import {
  countOf,
  formatDate,
  formatInteger,
  formatMoment,
  formatName,
  formatShare,
} from "#components/format.js";
import NoCities from "#components/no-cities.js";
import { Notice } from "#components/notice.js";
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
import contractStatus from "#models/contract-status.js";
import report from "#models/report.js";
import signatureStatus from "#models/signature-status.js";
import layout from "../../styles/layout.module.css";
import styles from "../../styles/report.module.css";

const ORANGE = contractStatus.find("pending").color;
const SIGNED = signatureStatus.find("signed").color;

// The "Aprovados sem assinatura" tab of the reports (ReportTabs, components/report-parts.js): the
// contracts in Aprovado or Aprovado com pendência never sent to sign or still lacking the broker's
// or the buyer's signature, per broker, so the team knows whom to ask for which signature. Each
// broker opens to their contracts. It prints as an A4 PDF, the overview first and then each
// broker's contracts on a sheet of their own; "Baixar PDF do corretor", inside each broker, prints
// only their sheet. It also downloads as an image.
export const getServerSideProps = controller.guardPage(
  "read:contract",
  loadProps,
  { signatures: null },
);

async function loadProps({ query }, user) {
  try {
    const signatures = await report.signatures({
      user,
      city: single(query.cidade),
      development: single(query.empreendimento),
    });
    return { props: { signatures, databaseError: null } };
  } catch (error) {
    if (!(error instanceof ServiceError)) {
      throw error;
    }

    return {
      props: {
        signatures: null,
        databaseError: { message: error.message, action: error.action },
      },
    };
  }
}

export default function Signatures({ user, forbidden, ...props }) {
  if (forbidden) {
    return <ForbiddenPage user={user} title="Relatórios" />;
  }

  return <SignaturesContent user={user} {...props} />;
}

function SignaturesContent({ user, signatures, databaseError }) {
  const seesNoCity = authorization.visibleCities(user)?.length === 0;
  const showReviewer = authorization.canSeeReviewers(user);
  const checked =
    signatures !== null && signatures.unchecked < signatures.approved;
  const hasData =
    signatures?.reading && signatures.approved > 0 && checked && !seesNoCity;
  // "Baixar PDF do corretor"
  const { printing, printBroker, className } = usePrintBroker((broker) =>
    documentTitle(signatures, broker),
  );

  return (
    <>
      <Head>
        <title>{documentTitle(signatures, printing)}</title>
      </Head>
      <TopBar user={user} />
      <main className={`${layout.page} ${layout.wide} ${className}`}>
        <ReportTabs
          current="signatures"
          position={
            signatures?.reading && !seesNoCity
              ? positionOf(signatures.reading, signatures.checked_at)
              : null
          }
          place={signatures}
          pickers={
            signatures?.reading &&
            !seesNoCity && <PlacePickers data={signatures} hrefFor={hrefFor} />
          }
          line={signatures && !seesNoCity ? describe(signatures) : null}
          action={
            hasData && (
              <ExportButtons
                imageHref={imageHrefFor("signatures", {
                  city: signatures.city,
                  development: signatures.development,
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

        {signatures && seesNoCity && <NoCities />}

        {signatures && !seesNoCity && !hasData && (
          <div className={layout.empty}>
            <p>{emptyMessage(signatures)}</p>
          </div>
        )}

        {hasData && (
          <>
            <Cards
              cards={[
                {
                  key: "total",
                  label: "Sem assinatura",
                  value: signatures.total,
                  note: `${formatShare(signatures.total, signatures.approved)} dos ${formatInteger(signatures.approved)} aprovados`,
                  color: ORANGE,
                  strong: true,
                },
                ...signatures.lacking.map((state) => ({
                  key: state.id,
                  label: state.label,
                  value: state.count,
                  note: state.hint,
                  color: state.color,
                })),
                {
                  key: "signed",
                  label: "Assinados",
                  value: signatures.signed.total,
                  note: `${formatInteger(signatures.signed.company_only)} só falta a empresa · ${countOf(signatures.signed.finished, "finalizado", "finalizados")}`,
                  color: SIGNED,
                  strong: true,
                },
              ]}
            />

            {signatures.total > 0 && (
              <Brokers
                signatures={signatures}
                showReviewer={showReviewer}
                onPrint={printBroker}
              />
            )}

            <p className={styles.footnote}>
              {[
                signatures.unchecked > 0 &&
                  `Mais ${countOf(signatures.unchecked, "aprovado", "aprovados")} sem verificação: ainda não lidos, ou o sistema de origem recusou a consulta.`,
                source(signatures),
              ]
                .filter(Boolean)
                .join(" ")}
            </p>

            {signatures.total > 0 && (
              <PrintedSheets
                signatures={signatures}
                showReviewer={showReviewer}
                only={printing}
              />
            )}
          </>
        )}
      </main>
    </>
  );
}

function Brokers({ signatures, showReviewer, onPrint }) {
  const largest = Math.max(...signatures.brokers.map(({ total }) => total));
  const states = signatures.lacking.filter(({ count }) => count > 0);
  const columns = {
    development:
      signatures.development === null && signatures.developments.length > 1,
    status: withStatus(signatures),
    reviewer: showReviewer,
  };

  return (
    <section className={styles.section} aria-labelledby="brokers-title">
      <h2 id="brokers-title" className={styles.sectionTitle}>
        Por corretor
      </h2>
      <p className={`${styles.sectionNote} ${styles.noPrint}`}>
        Clique num corretor para ver os contratos dele.
      </p>
      <div className={styles.brokerHead} aria-hidden="true">
        <span>Corretor</span>
        <span>Sem assinatura</span>
        <span>O que falta</span>
        <span>Aprovados</span>
      </div>
      <ul className={styles.brokers}>
        {signatures.brokers.map((broker) => (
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
                    segments={states.map((state) => ({
                      key: state.id,
                      label: state.label,
                      color: state.color,
                      count: broker.states[state.id],
                    }))}
                  />
                </span>
                <span className={styles.age}>
                  {formatInteger(broker.approved)}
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
          items={states.map((state) => ({
            key: state.id,
            label: state.label,
            color: state.color,
            count: state.count,
          }))}
        />
      </div>
    </section>
  );
}

// A broker's contracts, by what they lack; on a phone each one is a card, like in Contratos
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
            {columns.status && <th scope="col">Status</th>}
            <th scope="col">Assinatura</th>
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
              {columns.status && (
                <td className={styles.rowStatus}>
                  {contractStatus.find(row.status).label}
                </td>
              )}
              <td className={styles.rowLast}>
                {signatureStatus.find(row.state).label}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// The PDF's sheet per broker, by what their contracts lack
function PrintedSheets({ signatures, showReviewer, only }) {
  const states = signatures.lacking.filter(({ count }) => count > 0);

  return (
    <BrokerSheets
      city={signatures.city ?? "Todas as cidades"}
      report={[
        "Aprovados sem assinatura",
        signatures.development,
        `posição de ${formatMoment(signatures.reading.finished_at)}`,
      ]
        .filter(Boolean)
        .join(" · ")}
      brokers={signatures.brokers}
      only={only}
      showReviewer={showReviewer}
      factsOf={(broker) => [
        `${countOf(broker.total, "contrato", "contratos")} sem assinatura de ${countOf(broker.approved, "aprovado", "aprovados")}`,
      ]}
      tallyOf={(broker) =>
        states.map((state) => ({
          key: state.id,
          label: state.label,
          color: state.color,
          count: broker.states[state.id],
        }))
      }
      widths={{ reviewer: "24%" }}
      columns={[
        withStatus(signatures) && {
          key: "status",
          label: "Status",
          width: "22%",
          cell: (row) => contractStatus.find(row.status).label,
        },
        {
          key: "signature",
          label: "Assinatura",
          cell: (row) => signatureStatus.find(row.state).label,
        },
      ].filter(Boolean)}
    />
  );
}

// The Status column, only when some contract listed is in Aprovado com pendência
function withStatus(signatures) {
  return signatures.brokers.some((broker) =>
    broker.contracts.some(({ status }) => status !== "approved"),
  );
}

function emptyMessage(signatures) {
  if (!signatures.reading) {
    return "Nenhuma leitura concluída ainda. A leitura roda toda madrugada.";
  }

  if (signatures.approved === 0) {
    return "Nenhum contrato aprovado na última leitura.";
  }

  return "As assinaturas dos aprovados ainda não foram verificadas. A verificação roda depois da leitura da madrugada, ou pelo botão Verificar assinaturas da lista de contratos.";
}

// "Fonte: leitura de 06/12 às 14h22; assinaturas verificadas em 06/12 às 04h10."
function source(signatures) {
  return [
    `Fonte: leitura de ${formatMoment(signatures.reading.finished_at)}`,
    signatures.checked_at &&
      `assinaturas verificadas em ${formatMoment(signatures.checked_at)}`,
  ]
    .filter(Boolean)
    .join("; ")
    .concat(".");
}

// "Cidade Alfa · 275 de 816 aprovados"; the time of the reading is under the title
function describe(signatures) {
  if (!signatures.reading) {
    return "Nenhuma leitura concluída ainda.";
  }

  return [
    signatures.development ?? signatures.city ?? "Todas as cidades",
    `${formatInteger(signatures.total)} de ${countOf(signatures.approved, "aprovado", "aprovados")}`,
  ].join(" · ");
}

// The name the browser gives the PDF: "Aprovados sem assinatura · Cidade Alfa · 06-12-2026", and for a
// broker's sheet alone "Aprovados sem assinatura · Ana Corretora · Cidade Alfa · 06-12-2026"
function documentTitle(signatures, broker = null) {
  return [
    "Aprovados sem assinatura",
    broker && (formatName(broker.name) ?? "Sem corretor"),
    signatures?.development ?? signatures?.city,
    signatures?.reading &&
      formatDate(signatures.reading.finished_at).replaceAll("/", "-"),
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

  return query ? `/relatorios/assinaturas?${query}` : "/relatorios/assinaturas";
}

function single(value) {
  return (Array.isArray(value) ? value[0] : value) || undefined;
}
