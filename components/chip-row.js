import Link from "next/link";
import { formatInteger } from "#components/format.js";
import Picker from "#components/picker.js";
import styles from "../styles/chips.module.css";

// Each choice is a link, so a filtered page can be shared and reloaded. items: { key, label, count,
// href, current, color? }. picker turns the row into a list that opens (components/picker.js): "phone"
// on a small screen only, where the chips would take many lines, and "always" for a filter whose choices
// grow with time, like the days of sending.
export default function ChipRow({ label, items, picker = null, short = null }) {
  if (picker === "always") {
    return <PickerLine label={label} items={items} short={short} />;
  }

  const chips = (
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

  if (picker !== "phone") {
    return chips;
  }

  return (
    <>
      <div className={styles.wideOnly}>{chips}</div>
      <PickerLine
        label={label}
        items={items}
        short={short}
        className={styles.phoneOnly}
      />
    </>
  );
}

function PickerLine({ label, items, short, className = "" }) {
  return (
    <div className={`${styles.pickerLine} ${className}`}>
      <span className={styles.chipLabel} aria-hidden="true">
        {label}
      </span>
      <Picker
        label={label}
        items={items}
        short={short}
        className={styles.picker}
      />
    </div>
  );
}
