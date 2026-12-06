import styles from "./notice.module.css";

// A line of status above the content: critical and warning carry an icon, info a spinner for work in
// progress, success a check
export function Notice({ tone, children }) {
  return (
    <div
      className={`${styles.notice} ${styles[tone]}`}
      role={tone === "critical" ? "alert" : "status"}
    >
      {tone === "info" ? (
        <span className={styles.spinner} aria-hidden="true" />
      ) : (
        <AlertIcon tone={tone} className={styles.icon} />
      )}
      <p>{children}</p>
    </div>
  );
}

export function AlertIcon({ tone, className }) {
  if (tone === "success") {
    return (
      <svg
        className={className}
        viewBox="0 0 20 20"
        aria-hidden="true"
        focusable="false"
      >
        <circle cx="10" cy="10" r="9" fill="#0b4a38" />
        <path
          d="M6 10.5l2.5 2.5L14 7.5"
          fill="none"
          stroke="#ffffff"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }

  const fill = tone === "critical" ? "#dc3c3d" : "#fbb315";
  const ink = tone === "critical" ? "#ffffff" : "#0b0b0b";

  return (
    <svg
      className={className}
      viewBox="0 0 20 20"
      aria-hidden="true"
      focusable="false"
    >
      <circle cx="10" cy="10" r="9" fill={fill} />
      <rect x="9" y="4.5" width="2" height="7" rx="1" fill={ink} />
      <circle cx="10" cy="14.5" r="1.25" fill={ink} />
    </svg>
  );
}
