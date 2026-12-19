import Link from "next/link";
import styles from "../styles/page-tabs.module.css";
import layout from "../styles/layout.module.css";

// A page in tabs, each tab its own address (the bot's page, the reports): the title and a line under it,
// the tabs, each with a note (a count) when it has one, and the line of the tab open with its action.
// The place chosen (city and development) goes along from tab to tab; pickers, on the right of the title,
// is where it is chosen (components/place-pickers.js). On paper the tabs stay out and
// the title is printTitle, the name of what is printed.
export default function PageTabs({
  title,
  printTitle = null,
  position = null,
  label,
  tabs,
  current,
  place = null,
  pickers = null,
  line = null,
  action = null,
}) {
  return (
    <>
      <header className={styles.header}>
        <div className={styles.heading}>
          <h1 className={layout.title}>
            {printTitle ? (
              <>
                <span className={styles.screenOnly}>{title}</span>
                <span className={styles.printOnly}>{printTitle}</span>
              </>
            ) : (
              title
            )}
          </h1>
          {position && <p className={layout.position}>{position}</p>}
        </div>
        {pickers}
      </header>
      <nav className={styles.tabs} aria-label={label}>
        {tabs.map((tab) => (
          <Link
            key={tab.id}
            href={hrefOf(tab.path, place)}
            className={styles.tab}
            aria-current={tab.id === current ? "page" : undefined}
          >
            {tab.label}
            {tab.note && <span className={styles.count}>{tab.note}</span>}
          </Link>
        ))}
      </nav>
      {(line || action) && (
        <div className={styles.tabLine}>
          <p className={styles.line}>{line}</p>
          {action}
        </div>
      )}
    </>
  );
}

function hrefOf(path, place) {
  const query = new URLSearchParams(
    Object.entries({
      cidade: place?.city ?? null,
      empreendimento: place?.development ?? null,
    }).filter(([, value]) => value),
  ).toString();

  return query ? `${path}?${query}` : path;
}
