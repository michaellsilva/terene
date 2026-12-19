import styles from "../styles/search-box.module.css";

// Finds a word in any column of a list of contracts (models/contract-search.js). It sits at the top of
// every page with such a list, next to the place pickers; className places it in the page's header.
export default function SearchBox({
  value,
  onChange,
  placeholder,
  className = "",
}) {
  return (
    <div className={`${styles.searchBox} ${className}`}>
      <svg
        width="16"
        height="16"
        viewBox="0 0 16 16"
        aria-hidden="true"
        focusable="false"
      >
        <circle
          cx="7"
          cy="7"
          r="4.5"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
        />
        <path
          d="M10.5 10.5L14 14"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
        />
      </svg>
      <input
        type="search"
        className={styles.search}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        aria-label="Buscar na lista"
        autoComplete="off"
        spellCheck={false}
      />
    </div>
  );
}

// The place pickers and the search box, on the right of a page's title (components/page-tabs.js)
export function HeaderTools({ children }) {
  return <div className={styles.tools}>{children}</div>;
}
