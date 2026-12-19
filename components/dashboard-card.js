import { useId } from "react";
import { formatInteger } from "#components/format.js";
import styles from "../styles/bot-dashboard.module.css";
import report from "../styles/report.module.css";

// The parts of the review bot's dashboard (pages/bot/index.js) that its other tabs use too: a card with
// a title (a dot of color, a total or a detail on its right) and a bar as long as its share of the
// longest one, with its number.
export function Card({
  title,
  color = null,
  total = null,
  detail = null,
  children,
}) {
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

export function Bar({ count, max, color }) {
  return (
    <span className={styles.barLine}>
      <span
        className={styles.bar}
        style={{
          width: `calc((100% - 32px) * ${max > 0 ? count / max : 0})`,
          backgroundColor: color,
        }}
        aria-hidden="true"
      />
      <span className={styles.count}>{formatInteger(count)}</span>
    </span>
  );
}
