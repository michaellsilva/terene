import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { formatInteger } from "#components/format.js";
import styles from "../styles/picker.module.css";

// A filter with too many choices for a row of chips: a button with the choice made, which opens the
// list. As in components/chip-row.js, each choice is a link, so a filtered page can be shared and
// reloaded. items: { key, label, count, href, current }; "short" is what the button says on a small
// screen while nothing is chosen (the first item is current).
export default function Picker({ label, items, short = null, className = "" }) {
  const [open, setOpen] = useState(false);
  const element = useRef(null);
  const button = useRef(null);
  const current = items.find((item) => item.current) ?? items[0];
  const shortened = short !== null && current === items[0];

  // Escape, a click anywhere else and leaving with Tab close the list
  useEffect(() => {
    if (!open) {
      return undefined;
    }

    const onKey = (event) => {
      if (event.key === "Escape") {
        setOpen(false);
        button.current?.focus();
      }
    };
    const onOutside = (event) => {
      if (!element.current?.contains(event.target)) {
        setOpen(false);
      }
    };

    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onOutside);
    document.addEventListener("focusin", onOutside);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onOutside);
      document.removeEventListener("focusin", onOutside);
    };
  }, [open]);

  return (
    <div ref={element} className={`${styles.picker} ${className}`}>
      <button
        ref={button}
        type="button"
        className={styles.button}
        aria-expanded={open}
        aria-label={`${label}: ${current.label}`}
        onClick={() => setOpen((previous) => !previous)}
      >
        <span className={shortened ? styles.long : styles.value}>
          {current.label}
        </span>
        {shortened && <span className={styles.short}>{short}</span>}
        <svg
          width="16"
          height="16"
          viewBox="0 0 16 16"
          aria-hidden="true"
          focusable="false"
        >
          <path
            d="M4 6l4 4 4-4"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </button>
      <nav className={styles.list} aria-label={label} hidden={!open}>
        <ul>
          {items.map((item) => (
            <li key={item.key}>
              <Link
                href={item.href}
                scroll={false}
                aria-current={item.current ? "page" : undefined}
                onClick={() => {
                  setOpen(false);
                  button.current?.focus();
                }}
              >
                <span>{item.label}</span>
                <span className={styles.count}>
                  {formatInteger(item.count)}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      </nav>
    </div>
  );
}
