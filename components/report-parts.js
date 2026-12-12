import ChipRow from "#components/chip-row.js";
import { inkOn } from "#components/colors.js";
import { formatInteger, formatShare } from "#components/format.js";
import layout from "../styles/layout.module.css";
import styles from "../styles/report.module.css";

// What the two report pages (Relatório and Pendências por corretor) share: the city and development
// filters, the cards, the stacked bars and the buttons that export the page as a PDF or an image.

// City and development, as on the contracts page: hrefFor({ city, development }) builds each link
export function PlaceFilters({ data, hrefFor }) {
  const developmentCount = sum(data.developments);

  return (
    <>
      {data.cities.length > 1 && (
        <ChipRow
          label="Cidade"
          items={[
            {
              key: "all",
              label: "Todas",
              count: sum(data.cities),
              href: hrefFor({}),
              current: data.city === null,
            },
            ...data.cities.map((city) => ({
              key: city.name,
              label: city.name,
              count: city.total,
              href: hrefFor({ city: city.name }),
              current: data.city === city.name,
            })),
          ]}
        />
      )}
      {data.developments.length > 1 && (
        <ChipRow
          label="Empreendimento"
          items={[
            {
              key: "all",
              label: "Todos",
              count: developmentCount,
              href: hrefFor({ city: data.city }),
              current: data.development === null,
            },
            ...data.developments.map((development) => ({
              key: development.name,
              label: development.name,
              count: development.total,
              href: hrefFor({ city: data.city, development: development.name }),
              current: data.development === development.name,
            })),
          ]}
        />
      )}
    </>
  );
}

// The address of a report's image, with the filters that are set
export function imageHrefFor(report, filters) {
  const query = new URLSearchParams(
    Object.entries(filters).filter(([, value]) => value),
  ).toString();

  return `/api/v1/report-images/${report}${query ? `?${query}` : ""}`;
}

// "Baixar PDF" opens the browser's print dialog, where the page comes out as an A4 PDF; "Baixar imagem"
// downloads the 1080x1350 image of the same report
export function ExportButtons({ imageHref }) {
  return (
    <div className={`${styles.exports} ${styles.noPrint}`}>
      <button
        type="button"
        className={layout.secondaryButton}
        onClick={() => window.print()}
      >
        Baixar PDF
      </button>
      <a className={layout.secondaryButton} href={imageHref} download>
        Baixar imagem
      </a>
    </div>
  );
}

// cards: { key, label, value, note, color?, strong? }; a strong card is filled with its color
export function Cards({ cards }) {
  return (
    <ul className={styles.cards}>
      {cards.map((card) => (
        <li
          key={card.key}
          className={card.strong ? styles.strongCard : styles.card}
          style={card.strong ? { backgroundColor: card.color } : undefined}
        >
          <span className={styles.cardLabel}>
            {card.color && !card.strong && (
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
        </li>
      ))}
    </ul>
  );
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

function sum(items) {
  return items.reduce((total, item) => total + item.total, 0);
}
