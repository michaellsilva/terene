import Head from "next/head";
import ChipRow from "#components/chip-row.js";
import ForbiddenPage from "#components/forbidden-page.js";
import {
  countOf,
  formatDate,
  formatDayKey,
  formatInteger,
  formatMoment,
  formatName,
  formatShare,
  weekdayOf,
} from "#components/format.js";
import NoCities from "#components/no-cities.js";
import { Notice } from "#components/notice.js";
import PlacePickers from "#components/place-pickers.js";
import {
  Cards,
  ExportButtons,
  Legend,
  ReportTabs,
  StackedBar,
} from "#components/report-parts.js";
import TopBar from "#components/top-bar.js";
import controller from "#infra/controller.js";
import { ServiceError } from "#infra/errors.js";
import authorization from "#models/authorization.js";
import integrationStatus from "#models/integration-status.js";
import report from "#models/report.js";
import signatureStatus from "#models/signature-status.js";
import layout from "../../styles/layout.module.css";
import styles from "../../styles/report.module.css";

// What each approved contract may be, in the order of the cards and of the bars
const GROUPS = [
  {
    key: "integrated",
    label: "Integrados",
    color: integrationStatus.find("integrated").color,
  },
  {
    key: "missing",
    label: "Sem integração",
    color: integrationStatus.find("none").color,
  },
  {
    key: "unchecked",
    label: "Ainda não verificados",
    color: integrationStatus.find("unchecked").color,
  },
];

// The "Aprovados por dia" tab of the reports (ReportTabs, components/report-parts.js): how many
// contracts were approved each day, how many of them are in the ERP, and, city by city, the ones that
// are not, with where their signatures stand. It prints as an A4 PDF.
export const getServerSideProps = controller.guardPage(
  "read:contract",
  loadProps,
  { approvals: null },
);

async function loadProps({ query }, user) {
  try {
    const approvals = await report.approvals({
      user,
      city: single(query.cidade),
      development: single(query.empreendimento),
      day: single(query.dia),
    });
    return { props: { approvals, databaseError: null } };
  } catch (error) {
    if (!(error instanceof ServiceError)) {
      throw error;
    }

    return {
      props: {
        approvals: null,
        databaseError: { message: error.message, action: error.action },
      },
    };
  }
}

export default function Approvals({ user, forbidden, ...props }) {
  if (forbidden) {
    return <ForbiddenPage user={user} title="Relatórios" />;
  }

  return <ApprovalsContent user={user} {...props} />;
}

function ApprovalsContent({ user, approvals, databaseError }) {
  const seesNoCity = authorization.visibleCities(user)?.length === 0;
  const hasData = approvals?.reading && approvals.checked && !seesNoCity;

  return (
    <>
      <Head>
        <title>{documentTitle(approvals)}</title>
      </Head>
      <TopBar user={user} />
      <main className={`${layout.page} ${layout.wide}`}>
        <ReportTabs
          current="approvals"
          position={
            approvals?.reading && !seesNoCity
              ? describePosition(approvals)
              : null
          }
          place={approvals}
          pickers={
            approvals?.reading &&
            !seesNoCity && (
              <PlacePickers
                data={approvals}
                hrefFor={(place) => hrefFor({ ...place, day: approvals.day })}
              />
            )
          }
          line={approvals && !seesNoCity ? describe(approvals) : null}
          action={hasData && <ExportButtons />}
        />

        {databaseError && (
          <Notice tone="critical">
            {`${databaseError.message} ${databaseError.action}`}
          </Notice>
        )}

        {approvals && seesNoCity && <NoCities />}

        {approvals && !seesNoCity && !hasData && (
          <div className={layout.empty}>
            <p>{emptyMessage(approvals)}</p>
          </div>
        )}

        {hasData && (
          <>
            {approvals.days.length > 1 && <DayFilter approvals={approvals} />}
            <Overview approvals={approvals} />
            {approvals.by_day.length > 1 && <ByDay approvals={approvals} />}
            {approvals.by_city.length > 1 && <ByCity approvals={approvals} />}
            {approvals.missing > 0 && (
              <Missing
                approvals={approvals}
                showReviewer={authorization.canSeeReviewers(user)}
              />
            )}
            <p className={styles.footnote}>{footnote(approvals)}</p>
          </>
        )}
      </main>
    </>
  );
}

function DayFilter({ approvals }) {
  const place = {
    city: approvals.city,
    development: approvals.development,
  };

  return (
    <div className={`${styles.filters} ${styles.noPrint}`}>
      <ChipRow
        label="Aprovação"
        picker="always"
        items={[
          {
            key: "all",
            label: "Todos os dias",
            count: approvals.place_total,
            href: hrefFor(place),
            current: approvals.day === null,
          },
          ...approvals.days.map((day) => ({
            key: day.date,
            label: formatDayKey(day.date),
            count: day.total,
            href: hrefFor({ ...place, day: day.date }),
            current: approvals.day === day.date,
          })),
        ]}
      />
    </div>
  );
}

function Overview({ approvals }) {
  const [integrated, missing, unchecked] = GROUPS;

  return (
    <Cards
      cards={[
        {
          key: "missing",
          label: missing.label,
          value: approvals.missing,
          note: [
            formatShare(approvals.missing, approvals.total),
            approvals.undone > 0 &&
              `${formatInteger(approvals.undone)} com a integração desfeita`,
          ]
            .filter(Boolean)
            .join(" · "),
          color: missing.color,
          strong: true,
        },
        {
          key: "integrated",
          label: integrated.label,
          value: approvals.integrated,
          note: formatShare(approvals.integrated, approvals.total),
          color: integrated.color,
          strong: true,
        },
        approvals.unchecked > 0 && {
          key: "unchecked",
          label: unchecked.label,
          value: approvals.unchecked,
          note: "a próxima verificação diz",
          color: unchecked.color,
        },
        {
          key: "total",
          label: approvals.day
            ? `Aprovados em ${formatDayKey(approvals.day)}`
            : "Aprovados",
          value: approvals.total,
          note: approvals.development ?? approvals.city ?? "Todas as cidades",
        },
      ].filter(Boolean)}
    />
  );
}

function ByDay({ approvals }) {
  const busiest = Math.max(...approvals.by_day.map(({ total }) => total));

  return (
    <section
      className={`${styles.section} ${styles.keepTogether}`}
      aria-labelledby="by-day-title"
    >
      <h2 id="by-day-title" className={styles.sectionTitle}>
        Por dia de aprovação
      </h2>
      <p className={styles.sectionNote}>
        {`Os ${approvals.by_day.length} dias mais recentes com aprovação.`}
      </p>
      <div className={styles.days}>
        {approvals.by_day.map((day) => (
          <DayRow key={day.date} day={day} busiest={busiest} />
        ))}
      </div>
      <Legend
        items={GROUPS.map((group) => ({
          ...group,
          count: approvals.by_day.reduce((sum, day) => sum + day[group.key], 0),
        })).filter(({ count }) => count > 0)}
      />
    </section>
  );
}

function DayRow({ day, busiest }) {
  return (
    <>
      <span>{`${formatDayKey(day.date)} ${weekdayOf(day.date)}`}</span>
      <StackedBar
        label={formatDayKey(day.date)}
        max={busiest}
        segments={GROUPS.map((group) => ({ ...group, count: day[group.key] }))}
      />
      <span className={styles.dayTotal}>{formatInteger(day.total)}</span>
    </>
  );
}

function ByCity({ approvals }) {
  const groups = GROUPS.filter(({ key }) => approvals[key] > 0);

  return (
    <section
      className={`${styles.section} ${styles.keepTogether}`}
      aria-labelledby="by-city-title"
    >
      <h2 id="by-city-title" className={styles.sectionTitle}>
        Por cidade
      </h2>
      <div className={styles.tableScroll}>
        <table className={`${styles.table} ${styles.cities}`}>
          <thead>
            <tr>
              <th scope="col">Cidade</th>
              {groups.map((group) => (
                <th key={group.key} scope="col">
                  {group.label}
                </th>
              ))}
              <th scope="col">Aprovados</th>
            </tr>
          </thead>
          <tbody>
            {approvals.by_city.map((city) => (
              <tr key={city.name ?? "nowhere"}>
                <td>{city.name ?? "Sem cidade"}</td>
                {groups.map(({ key }) => (
                  <td key={key} className={city[key] ? undefined : styles.zero}>
                    {city[key] ? formatInteger(city[key]) : "–"}
                  </td>
                ))}
                <td>
                  <strong>{formatInteger(city.total)}</strong>
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <td>Total</td>
              {groups.map(({ key }) => (
                <td key={key}>{formatInteger(approvals[key])}</td>
              ))}
              <td>{formatInteger(approvals.total)}</td>
            </tr>
          </tfoot>
        </table>
      </div>
    </section>
  );
}

// The contracts out of the ERP, a table per city, the ones approved the longest ago first
function Missing({ approvals, showReviewer }) {
  const cities = approvals.by_city.filter(({ missing }) => missing > 0);
  const columns = {
    development:
      approvals.development === null && approvals.developments.length > 1,
    reviewer: showReviewer,
    // Only when some contract listed was sent and undone: the title says the others
    integration: approvals.undone > 0,
  };

  return (
    <section className={styles.section} aria-labelledby="missing-title">
      <h2 id="missing-title" className={styles.sectionTitle}>
        Aprovados sem integração
      </h2>
      {cities.map((city) => (
        <div key={city.name ?? "nowhere"}>
          {approvals.by_city.length > 1 && (
            <h3 className={styles.cityTitle}>
              {`${city.name ?? "Sem cidade"} · ${formatInteger(city.missing)}`}
            </h3>
          )}
          <Contracts contracts={city.contracts} columns={columns} />
        </div>
      ))}
    </section>
  );
}

function Contracts({ contracts, columns }) {
  return (
    <div className={styles.tableScroll}>
      <table className={`${styles.table} ${styles.contracts}`}>
        <thead>
          <tr>
            <th scope="col">Código</th>
            {columns.development && <th scope="col">Empreendimento</th>}
            <th scope="col">Identificador</th>
            <th scope="col">Corretor</th>
            {columns.reviewer && <th scope="col">Atendente</th>}
            <th scope="col">Aprovado em</th>
            {columns.integration && <th scope="col">Integração</th>}
            <th scope="col">Assinatura</th>
          </tr>
        </thead>
        <tbody>
          {contracts.map((row) => (
            <tr key={row.source_code}>
              <td className={styles.rowCode}>{row.source_code}</td>
              {columns.development && (
                <td className={styles.rowDevelopment}>{row.development}</td>
              )}
              <td className={`${styles.age} ${styles.rowUnit}`}>
                {row.identifier}
              </td>
              <td className={styles.rowBroker}>
                {formatName(row.broker) ?? "Sem corretor"}
              </td>
              {columns.reviewer && (
                <td
                  className={`${styles.rowReviewer} ${row.reviewer ? "" : styles.rowNobody}`}
                >
                  {formatName(row.reviewer) ?? "–"}
                </td>
              )}
              <td
                className={`${styles.age} ${styles.rowApproved} ${row.approved_at ? "" : styles.rowNobody}`}
              >
                {row.approved_at ? formatMoment(row.approved_at) : "–"}
              </td>
              {columns.integration && (
                <td className={styles.rowLast}>
                  {integrationStatus.find(row.integration).label}
                </td>
              )}
              <td className={styles.rowLast}>
                {signatureStatus.find(row.signature).label}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function emptyMessage(approvals) {
  if (!approvals.reading) {
    return "Nenhuma leitura concluída ainda. A leitura roda toda madrugada.";
  }

  if (approvals.place_total === 0) {
    return "Nenhum contrato aprovado na última leitura.";
  }

  return "A integração dos aprovados ainda não foi verificada. Ela é vista junto com as assinaturas: depois da leitura da madrugada, ou pelo botão Verificar assinaturas da lista de contratos.";
}

// "Posição de 06/12 às 14h22 · integração de 06/12 às 04h10"
function describePosition(approvals) {
  return [
    `Posição de ${formatMoment(approvals.reading.finished_at)}`,
    approvals.checked &&
      approvals.checked_at &&
      `integração de ${formatMoment(approvals.checked_at)}`,
  ]
    .filter(Boolean)
    .join(" · ");
}

// "Cidade Alfa · aprovados em 05/12 · 10 de 82 sem integração"; the time of the reading is under the
// title
function describe(approvals) {
  if (!approvals.reading) {
    return "Nenhuma leitura concluída ainda.";
  }

  return [
    approvals.development ?? approvals.city ?? "Todas as cidades",
    approvals.day
      ? `aprovados em ${formatDayKey(approvals.day)}`
      : "todos os dias",
    approvals.checked
      ? `${formatInteger(approvals.missing)} de ${formatInteger(approvals.total)} sem integração`
      : countOf(approvals.total, "aprovado", "aprovados"),
  ].join(" · ");
}

function footnote(approvals) {
  return [
    approvals.unchecked > 0 &&
      "Ainda não verificado: aprovado depois da última verificação, ou fora da lista de propostas do sistema de origem.",
    approvals.undated > 0 &&
      `${countOf(approvals.undated, "aprovado está", "aprovados estão")} sem o dia da aprovação e não ${approvals.undated === 1 ? "entra" : "entram"} nos dias.`,
    `Fonte: leitura de ${formatMoment(approvals.reading.finished_at)}.`,
  ]
    .filter(Boolean)
    .join(" ");
}

// The name the browser gives the PDF: "Aprovados por dia · Cidade Alfa · aprovados 05-12 · 06-12-2026"
function documentTitle(approvals) {
  return [
    "Aprovados por dia",
    approvals?.development ?? approvals?.city,
    approvals?.day &&
      `aprovados ${formatDayKey(approvals.day).replace("/", "-")}`,
    approvals?.reading &&
      formatDate(approvals.reading.finished_at).replaceAll("/", "-"),
  ]
    .filter(Boolean)
    .join(" · ");
}

function hrefFor({ city = null, development = null, day = null }) {
  const query = new URLSearchParams(
    Object.entries({
      cidade: city,
      empreendimento: development,
      dia: day,
    }).filter(([, value]) => value),
  ).toString();

  return query ? `/relatorios/aprovados?${query}` : "/relatorios/aprovados";
}

function single(value) {
  return (Array.isArray(value) ? value[0] : value) || undefined;
}
