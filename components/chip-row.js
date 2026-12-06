import Link from "next/link";
import { formatInteger } from "#components/format.js";
import styles from "../styles/chips.module.css";

// Each choice is a link, so a filtered page can be shared and reloaded. items: { key, label, count,
// href, current, color? }
export default function ChipRow({ label, items }) {
  return (
    <nav className={styles.chipRow} aria-label={label}>
      <span className={styles.chipLabel} aria-hidden="true">
        {label}
      </span>
      <ul className={styles.chips}>
        {items.map((item) => (
          <li key={item.key}>
            <Link
              href={item.href}
              scroll={false}
              className={styles.chip}
              aria-current={item.current ? "page" : undefined}
            >
              {item.color && (
                <span
                  className={styles.dot}
                  style={{ backgroundColor: item.color }}
                  aria-hidden="true"
                />
              )}
              {item.label}
              <span className={styles.chipCount}>
                {formatInteger(item.count)}
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}
