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
import layout from "../../styles/layout.module.css";
import styles from "../../styles/report.module.css";

// The "Resumo" tab of the reports (ReportTabs, components/report-parts.js), the summary the team used
// to make by hand: the contracts of the latest reading per status, day by day of sending, and per
// attendant and broker. It prints as an A4 PDF and downloads as an image.
export const getServerSideProps = controller.guardPage(
  "read:contract",
  loadProps,
  { summary: null },
);

async function loadProps({ query }, user) {
  try {
    const summary = await report.summarize({
      user,
      city: single(query.cidade),
      development: single(query.empreendimento),
      day: single(query.envio),
    });
    return { props: { summary, databaseError: null } };
  } catch (error) {
    if (!(error instanceof ServiceError)) {
      throw error;
    }

    return {
      props: {
        summary: null,
        databaseError: { message: error.message, action: error.action },
      },
    };
  }
}

export default function Report({ user, forbidden, ...props }) {
  if (forbidden) {
    return <ForbiddenPage user={user} title="Relatórios" />;
  }

  return <ReportContent user={user} {...props} />;
}

function ReportContent({ user, summary, databaseError }) {
  const seesNoCity = authorization.visibleCities(user)?.length === 0;
  const hasData = summary?.reading && summary.total > 0 && !seesNoCity;

  return (
    <>
      <Head>
        <title>{documentTitle(summary)}</title>
      </Head>
      <TopBar user={user} />
      <main className={`${layout.page} ${layout.wide}`}>
        <ReportTabs
          current="summary"
          position={
            summary?.reading && !seesNoCity ? positionOf(summary.reading) : null
          }
          place={summary}
          pickers={
            summary?.reading &&
            !seesNoCity && (
              <PlacePickers
                data={summary}
                hrefFor={(place) => hrefFor({ ...place, day: summary.day })}
              />
            )
          }
          line={summary && !seesNoCity ? describe(summary) : null}
          action={
            hasData && (
              <ExportButtons
                imageHref={imageHrefFor("summary", {
                  city: summary.city,
                  development: summary.development,
                  day: summary.day,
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

        {summary && seesNoCity && <NoCities />}

        {summary && !seesNoCity && !summary.reading && (
          <div className={layout.empty}>
            <p>
              Nenhuma leitura concluída ainda. A leitura roda toda madrugada.
            </p>
          </div>
        )}

        {summary?.reading && !seesNoCity && (
          <>
            {summary.days.length > 1 && (
              <div className={`${styles.filters} ${styles.noPrint}`}>
                <ChipRow
                  label="Envio"
                  picker="always"
                  items={[
                    {
                      key: "all",
                      label: "Todos os envios",
                      count: summary.place_total,
                      href: hrefFor(placeOf(summary)),
                      current: summary.day === null,
                    },
                    ...summary.days.map((day) => ({
                      key: day.date,
                      label: formatDayKey(day.date),
                      count: day.total,
                      href: hrefFor({ ...placeOf(summary), day: day.date }),
                      current: summary.day === day.date,
                    })),
                  ]}
                />
              </div>
            )}

            <Overview summary={summary} />
            {summary.by_day.length > 1 && <ByDay summary={summary} />}
            {/* Only to who may see the attendants ("Vê atendentes") */}
            {summary.by_reviewer && (
              <People
                title="Por atendente"
                column="Atendente"
                note="Quem está com o contrato no sistema de origem."
                rows={summary.by_reviewer}
                statuses={summary.statuses}
                nobody="Sem atendente"
              />
            )}
            <People
              title="Por corretor"
              column="Corretor"
              note={`${countOf(
                summary.by_broker.filter(({ name }) => name !== null).length,
                "corretor",
                "corretores",
              )}, do maior para o menor volume.`}
              rows={summary.by_broker}
              statuses={summary.statuses}
              nobody="Sem corretor"
            />
            <p className={styles.footnote}>
              {`Fonte: leitura do sistema de origem de ${formatMoment(summary.reading.finished_at)}. Contratos cancelados ficam de fora.`}
            </p>
          </>
        )}
      </main>
    </>
  );
}

function Overview({ summary }) {
  const cards = [
    {
      key: "total",
      label: summary.day
        ? `Enviados em ${formatDayKey(summary.day)}`
        : "Contratos",
      value: summary.total,
      note: summary.development ?? summary.city ?? "Todos os empreendimentos",
      color: "#0b4a38",
      strong: true,
    },
    ...summary.statuses
      .filter((status) => contractStatus.find(status.id).main)
      .map((status) => ({
        key: status.id,
        label: status.label,
        value: status.count,
        note: formatShare(status.count, summary.total),
        color: status.color,
      })),
  ];

  return (
    <section
      className={`${styles.section} ${styles.keepTogether}`}
      aria-label="Status"
    >
      <Cards cards={cards} />
      <StackedBar
        thick
        label="Status"
        max={summary.total}
        segments={summary.statuses.map((status) => ({
          key: status.id,
          ...status,
        }))}
      />
      <Legend
        items={summary.statuses.map((status) => ({
          key: status.id,
          ...status,
        }))}
      />
    </section>
  );
}

function ByDay({ summary }) {
  const busiest = Math.max(...summary.by_day.map(({ total }) => total));

  return (
    <section
      className={`${styles.section} ${styles.keepTogether}`}
      aria-labelledby="by-day-title"
    >
      <h2 id="by-day-title" className={styles.sectionTitle}>
        Envios por dia
      </h2>
      <p className={styles.sectionNote}>
        {`Os ${summary.by_day.length} dias mais recentes com envio, e como cada um está hoje.`}
      </p>
      <div className={styles.days}>
        {summary.by_day.map((day) => (
          <DayRow key={day.date} day={day} busiest={busiest} />
        ))}
      </div>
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
        segments={segmentsOf(day.counts)}
      />
      <span className={styles.dayTotal}>{formatInteger(day.total)}</span>
    </>
  );
}

// A table per attendant or broker: a column per status the contracts have, the total and its bar
function People({ title, column, note, rows, statuses, nobody }) {
  const largest = Math.max(...rows.map(({ total }) => total));
  const id = title.toLowerCase().replaceAll(" ", "-");

  return (
    <section className={styles.section} aria-labelledby={id}>
      <h2 id={id} className={styles.sectionTitle}>
        {title}
      </h2>
      <p className={styles.sectionNote}>{note}</p>
      <div className={styles.tableScroll}>
        <table className={styles.table}>
          <thead>
            <tr>
              <th scope="col">{column}</th>
              {statuses.map((status) => (
                <th key={status.id} scope="col" title={status.label}>
                  {contractStatus.find(status.id).short}
                </th>
              ))}
              <th scope="col">Total</th>
              <th scope="col" className={styles.barCell}>
                <span className={layout.visuallyHidden}>Distribuição</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.name ?? "nobody"}>
                <td className={row.name === null ? styles.muted : undefined}>
                  {formatName(row.name) ?? nobody}
                </td>
                {statuses.map((status) => (
                  <td
                    key={status.id}
                    className={row.counts[status.id] ? undefined : styles.zero}
                  >
                    {row.counts[status.id]
                      ? formatInteger(row.counts[status.id])
                      : "–"}
                  </td>
                ))}
                <td>
                  <strong>{formatInteger(row.total)}</strong>
                </td>
                <td className={styles.barCell}>
                  <StackedBar
                    label={formatName(row.name) ?? nobody}
                    max={largest}
                    segments={segmentsOf(row.counts)}
                  />
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <td>Total</td>
              {statuses.map((status) => (
                <td key={status.id}>{formatInteger(status.count)}</td>
              ))}
              <td>{formatInteger(sumOf(rows))}</td>
              <td />
            </tr>
          </tfoot>
        </table>
      </div>
    </section>
  );
}

function segmentsOf(counts) {
  return contractStatus.list
    .filter((status) => counts[status.id] > 0)
    .map((status) => ({
      key: status.id,
      label: status.label,
      color: status.color,
      count: counts[status.id],
    }));
}

function sumOf(rows) {
  return rows.reduce((total, row) => total + row.total, 0);
}

function placeOf(summary) {
  return { city: summary.city, development: summary.development };
}

// "Cidade Alfa · enviados em 01/12 · 49 contratos"; the time of the reading is under the title
function describe(summary) {
  if (!summary.reading) {
    return "Nenhuma leitura concluída ainda.";
  }

  return [
    summary.development ?? summary.city ?? "Todas as cidades",
    summary.day
      ? `enviados em ${formatDayKey(summary.day)}`
      : "todos os envios",
    countOf(summary.total, "contrato", "contratos"),
  ].join(" · ");
}

// The name the browser gives the PDF: "Relatório · Cidade Alfa · enviados 01-12 · 06-12-2026"
function documentTitle(summary) {
  return [
    "Relatório",
    summary?.development ?? summary?.city,
    summary?.day && `enviados ${formatDayKey(summary.day).replace("/", "-")}`,
    summary?.reading &&
      formatDate(summary.reading.finished_at).replaceAll("/", "-"),
  ]
    .filter(Boolean)
    .join(" · ");
}

function hrefFor({ city = null, development = null, day = null }) {
  const query = new URLSearchParams(
    Object.entries({
      cidade: city,
      empreendimento: development,
      envio: day,
    }).filter(([, value]) => value),
  ).toString();

  return query ? `/relatorios?${query}` : "/relatorios";
}

function single(value) {
  return (Array.isArray(value) ? value[0] : value) || undefined;
}
