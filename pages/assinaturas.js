import Head from "next/head";
import Link from "next/link";
import AccountBar from "#components/account-bar.js";
import ForbiddenPage from "#components/forbidden-page.js";
import {
  countOf,
  formatDate,
  formatInteger,
  formatMoment,
  formatShare,
} from "#components/format.js";
import NoCities from "#components/no-cities.js";
import { Notice } from "#components/notice.js";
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
import report from "#models/report.js";
import signatureStatus from "#models/signature-status.js";
import layout from "../styles/layout.module.css";
import styles from "../styles/report.module.css";

const ORANGE = contractStatus.find("pending").color;
const SIGNED = signatureStatus.find("signed").color;

// The approved contracts still lacking the broker's or the buyer's signature, per broker, so the team
// knows whom to ask for which signature. Each broker opens to their contracts. It prints as an A4 PDF,
// the overview first and then every broker's contracts, and downloads as an image.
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
    return <ForbiddenPage user={user} title="Aprovados sem assinatura" />;
  }

  return <SignaturesContent user={user} {...props} />;
}

function SignaturesContent({ user, signatures, databaseError }) {
  const seesNoCity = authorization.visibleCities(user)?.length === 0;
  const checked =
    signatures !== null && signatures.unchecked < signatures.approved;
  const hasData =
    signatures?.reading && signatures.approved > 0 && checked && !seesNoCity;

  return (
    <>
      <Head>
        <title>{documentTitle(signatures)}</title>
      </Head>
      <main className={`${layout.page} ${layout.wide}`}>
        <AccountBar user={user} />
        <header className={layout.header}>
          <div>
            <p className={layout.back}>
              <Link href="/">Conferência de contratos</Link>
            </p>
            <h1 className={layout.title}>Aprovados sem assinatura</h1>
            {signatures && !seesNoCity && (
              <p className={layout.position}>{describe(signatures)}</p>
            )}
          </div>
          {hasData && (
            <ExportButtons
              imageHref={imageHrefFor("signatures", {
                city: signatures.city,
                development: signatures.development,
              })}
            />
          )}
        </header>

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
            <div className={`${styles.filters} ${styles.noPrint}`}>
              <PlaceFilters data={signatures} hrefFor={hrefFor} />
            </div>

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

            {signatures.total > 0 && <Brokers signatures={signatures} />}

            <p className={styles.footnote}>
              {[
                "Entram os contratos em Aprovado. O corretor assina antes do comprador, então, quando um comprador já assinou, o corretor conta como assinado.",
                signatures.unchecked > 0 &&
                  `Mais ${countOf(signatures.unchecked, "aprovado", "aprovados")} sem verificação: ainda não lidos, ou o sistema de origem recusou a consulta.`,
                source(signatures),
              ]
                .filter(Boolean)
                .join(" ")}
            </p>
          </>
        )}
      </main>
    </>
  );
}

function Brokers({ signatures }) {
  const largest = Math.max(...signatures.brokers.map(({ total }) => total));
  const states = signatures.lacking.filter(({ count }) => count > 0);
  const columns = {
    development:
      signatures.development === null && signatures.developments.length > 1,
  };

  return (
    <>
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
                    {broker.name ?? "Sem corretor"}
                  </span>
                  <span className={styles.brokerTotal}>
                    {formatInteger(broker.total)}
                  </span>
                  <span>
                    <StackedBar
                      label={broker.name ?? "Sem corretor"}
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
                <div className={styles.brokerContracts}>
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
      <PrintedContracts signatures={signatures} columns={columns} />
    </>
  );
}

// A broker's contracts, by what they lack
function BrokerContracts({ broker, columns }) {
  return (
    <div className={styles.tableScroll}>
      <table className={`${styles.table} ${styles.contracts}`}>
        <thead>
          <tr>
            <th scope="col">Código</th>
            {columns.development && <th scope="col">Empreendimento</th>}
            <th scope="col">Identificador</th>
            <th scope="col">Atendente</th>
            <th scope="col">Assinatura</th>
          </tr>
        </thead>
        <tbody>
          {broker.contracts.map((row) => (
            <tr key={row.source_code}>
              <td>{row.source_code}</td>
              {columns.development && <td>{row.development}</td>}
              <td className={styles.age}>{row.identifier}</td>
              <td>{row.reviewer ?? "–"}</td>
              <td>{signatureStatus.find(row.state).label}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// Only in the PDF, after the overview: each broker with their contracts
function PrintedContracts({ signatures, columns }) {
  return (
    <section className={styles.printOnly} aria-hidden="true">
      <h2 className={styles.sectionTitle}>Contratos por corretor</h2>
      {signatures.brokers.map((broker) => (
        <div key={broker.name ?? "nobody"}>
          <h3 className={styles.brokerTitle}>
            {broker.name ?? "Sem corretor"}{" "}
            <span>
              {`· ${countOf(broker.total, "contrato", "contratos")} sem assinatura de ${formatInteger(broker.approved)} aprovados`}
            </span>
          </h3>
          <BrokerContracts broker={broker} columns={columns} />
        </div>
      ))}
    </section>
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

// "Cidade Alfa · 275 de 816 aprovados · posição de 06/12 às 14h22"
function describe(signatures) {
  if (!signatures.reading) {
    return "Nenhuma leitura concluída ainda.";
  }

  return [
    signatures.development ?? signatures.city ?? "Todas as cidades",
    `${formatInteger(signatures.total)} de ${countOf(signatures.approved, "aprovado", "aprovados")}`,
    `posição de ${formatMoment(signatures.reading.finished_at)}`,
  ].join(" · ");
}

// The name the browser gives the PDF: "Aprovados sem assinatura · Cidade Alfa · 06-12-2026"
function documentTitle(signatures) {
  return [
    "Aprovados sem assinatura",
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

  return query ? `/assinaturas?${query}` : "/assinaturas";
}

function single(value) {
  return (Array.isArray(value) ? value[0] : value) || undefined;
}
