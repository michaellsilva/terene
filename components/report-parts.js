import Link from "next/link";
import { fillUnderWhite, inkOn } from "#components/colors.js";
import {
  formatInteger,
  formatMoment,
  formatShare,
} from "#components/format.js";
import PageTabs from "#components/page-tabs.js";
import layout from "../styles/layout.module.css";
import styles from "../styles/report.module.css";

// The fill of a chosen card without a color of its own, like "Todos"
const INK = "#191919";

// What the report pages share: the tabs, the cards, the stacked bars and the buttons that export the page
// as a PDF or an image.

// The reports in tabs, each its own address (pages/relatorios/): the summary, the pendências per
// broker, the approved contracts still lacking the broker's or the buyer's signature and the approved
// day by day, with the ones that are not in the ERP. On paper the title is the report's own, as each PDF always had.
const REPORT_TABS = [
  {
    id: "summary",
    label: "Resumo",
    path: "/relatorios",
    printTitle: "Relatório da conferência",
  },
  {
    id: "pendencies",
    label: "Pendências por corretor",
    path: "/relatorios/pendencias",
    printTitle: "Pendências por corretor",
  },
  {
    id: "signatures",
    label: "Aprovados sem assinatura",
    path: "/relatorios/assinaturas",
    printTitle: "Aprovados sem assinatura",
  },
  {
    id: "approvals",
    label: "Aprovados por dia",
    path: "/relatorios/aprovados",
    printTitle: "Aprovados por dia",
  },
];

// The title, the time of the reading under it, the tabs and the line of the report open, with its
// buttons
export function ReportTabs({
  current,
  position = null,
  place = null,
  pickers = null,
  line = null,
  action = null,
}) {
  return (
    <PageTabs
      title="Relatórios"
      printTitle={REPORT_TABS.find(({ id }) => id === current).printTitle}
      printPlace={place ? (place.city ?? "Todas as cidades") : null}
      position={position}
      label="Relatórios"
      tabs={REPORT_TABS}
      current={current}
      place={place}
      pickers={pickers}
      line={line}
      action={action}
    />
  );
}

// "Posição de 06/12 às 14h22", and "· assinaturas de 06/12 às 04h10" where the signatures count: when
// the contracts of a report were read, the line under the title of every page
export function positionOf(reading, checkedAt = null) {
  return [
    `Posição de ${formatMoment(reading.finished_at)}`,
    checkedAt && `assinaturas de ${formatMoment(checkedAt)}`,
  ]
    .filter(Boolean)
    .join(" · ");
}

// The address of a report's image, with the filters that are set
export function imageHrefFor(report, filters) {
  const query = new URLSearchParams(
    Object.entries(filters).filter(([, value]) => value),
  ).toString();

  return `/api/v1/report-images/${report}${query ? `?${query}` : ""}`;
}

// "Baixar PDF" opens the browser's print dialog, where the page comes out as an A4 PDF; "Baixar imagem"
// downloads the 1080x1350 image of the same report, when it has one
export function ExportButtons({ imageHref = null }) {
  return (
    <div className={`${styles.exports} ${styles.noPrint}`}>
      <button
        type="button"
        className={layout.secondaryButton}
        onClick={() => window.print()}
      >
        Baixar PDF
      </button>
      {imageHref && (
        <a className={layout.secondaryButton} href={imageHref} download>
          Baixar imagem
        </a>
      )}
    </div>
  );
}

// cards: { key, label, value, note, color?, strong?, href?, current? }. A strong card is filled with its
// color, darker where white does not read on it. Cards with href filter the page, label naming the
// filter: each one is a link, so a filtered page can be shared, and the one chosen is the filled one.
export function Cards({ cards, label = null }) {
  const filters = cards.some((card) => card.href);
  const list = (
    <ul className={styles.cards}>
      {cards.map((card) => {
        const strong = filters ? card.current : card.strong;
        const className = strong ? styles.strongCard : styles.card;
        const style = strong
          ? { backgroundColor: fillUnderWhite(card.color ?? INK) }
          : undefined;
        const content = (
          <>
            <span className={styles.cardLabel}>
              {card.color && !strong && (
                <span
                  className={styles.dot}
                  style={{ backgroundColor: card.color }}
                  aria-hidden="true"
                />
              )}
              {card.label}
            </span>
            <span className={styles.cardValue}>
              {card.display ?? formatInteger(card.value)}
            </span>
            {card.note && <span className={styles.cardNote}>{card.note}</span>}
          </>
        );

        return filters ? (
          <li key={card.key}>
            <Link
              href={card.href}
              scroll={false}
              className={`${className} ${styles.cardLink}`}
              style={style}
              aria-current={card.current ? "page" : undefined}
            >
              {content}
            </Link>
          </li>
        ) : (
          <li key={card.key} className={className} style={style}>
            {content}
          </li>
        );
      })}
    </ul>
  );

  return filters ? <nav aria-label={label}>{list}</nav> : list;
}

// One bar split by its segments ({ key, label, color, count }), as wide as its share of max. The numbers
// go inside the segments wide enough for them, by their share of the whole row; the title of each
// segment says the rest.
export function StackedBar({ segments, max, total, label, thick = false }) {
  const whole = total ?? segments.reduce((sum, { count }) => sum + count, 0);

  return (
    <div
      className={thick ? styles.thickBar : styles.bar}
      style={{ width: `${max > 0 ? (whole / max) * 100 : 0}%` }}
      role="img"
      aria-label={`${label}: ${segments
        .filter(({ count }) => count > 0)
        .map(({ label: name, count }) => `${name} ${formatInteger(count)}`)
        .join(", ")}`}
    >
      {segments
        .filter(({ count }) => count > 0)
        .map((segment) => (
          <span
            key={segment.key}
            className={styles.segment}
            style={{
              flexGrow: segment.count,
              backgroundColor: segment.color,
              color: inkOn(segment.color),
            }}
            title={`${segment.label}: ${formatInteger(segment.count)} (${formatShare(segment.count, whole)})`}
          >
            {segment.count / (max || whole) >= (thick ? 0.04 : 0.08) &&
              formatInteger(segment.count)}
          </span>
        ))}
    </div>
  );
}

// items: { key, label, color, count }
export function Legend({ items }) {
  return (
    <ul className={styles.legend}>
      {items.map((item) => (
        <li key={item.key}>
          <span
            className={styles.dot}
            style={{ backgroundColor: item.color }}
            aria-hidden="true"
          />
          {`${item.label} (${formatInteger(item.count)})`}
        </li>
      ))}
    </ul>
  );
}
