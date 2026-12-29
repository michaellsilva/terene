import Link from "next/link";
import { useRouter } from "next/router";
import { useEffect, useRef, useState } from "react";
import authorization from "#models/authorization.js";
import layout from "../styles/layout.module.css";
import styles from "../styles/top-bar.module.css";

// The parts of the app, each with the feature its screen asks for (controller.guardPage). "place" says
// what goes along in the address: the city and the development chosen on the screen the person is on.
const PARTS = [
  { label: "Início", path: "/", feature: "read:reading", place: ["cidade"] },
  {
    label: "Contratos",
    path: "/contratos",
    feature: "read:contract",
    place: ["cidade", "empreendimento"],
  },
  {
    label: "Relatórios",
    path: "/relatorios",
    feature: "read:contract",
    place: ["cidade", "empreendimento"],
  },
  {
    label: "Bot de conferência",
    path: "/bot",
    feature: "read:audit",
    place: ["cidade", "empreendimento"],
  },
  {
    label: "Ações",
    path: "/acoes",
    feature: "read:audit",
    place: ["cidade", "empreendimento"],
  },
];
const ACCOUNT_PARTS = [
  { label: "Status", path: "/status", feature: "read:reading" },
  { label: "Usuários", path: "/usuarios", feature: "read:user:others" },
];

// The top of every screen behind the login, fixed while the page scrolls: the parts of the app the
// account may open, who is logged in and the way out. On a small screen it all goes behind a button.
export default function TopBar({ user }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const bar = useRef(null);
  const button = useRef(null);

  // Escape or a click anywhere else closes the menu of the small screen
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
    const onPointer = (event) => {
      if (!bar.current?.contains(event.target)) {
        setOpen(false);
      }
    };

    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointer);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointer);
    };
  }, [open]);

  if (!user) {
    return null;
  }

  async function logout() {
    setLeaving(true);

    try {
      await fetch("/api/v1/sessions", { method: "DELETE" });
    } finally {
      await router.replace("/login");
    }
  }

  const linksOf = (parts) =>
    parts
      .filter((part) => authorization.can(user, part.feature))
      .map((part) => (
        <Link
          key={part.path}
          href={hrefOf(part, router.query)}
          className={styles.link}
          aria-current={isOpen(part, router.pathname) ? "page" : undefined}
          onClick={() => setOpen(false)}
        >
          {part.label}
        </Link>
      ));

  return (
    <header ref={bar} className={styles.bar}>
      <div className={styles.inner}>
        <span className={styles.brand}>Terene</span>
        <button
          ref={button}
          type="button"
          className={styles.toggle}
          aria-expanded={open}
          aria-controls="top-bar-menu"
          aria-label="Menu"
          onClick={() => setOpen((previous) => !previous)}
        >
          <svg
            width="22"
            height="22"
            viewBox="0 0 22 22"
            aria-hidden="true"
            focusable="false"
          >
            <path
              d="M3 6h16M3 11h16M3 16h16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
            />
          </svg>
        </button>
        <div
          id="top-bar-menu"
          className={open ? `${styles.menu} ${styles.open}` : styles.menu}
        >
          <nav className={styles.links} aria-label="Principal">
            {linksOf(PARTS)}
          </nav>
          <div className={styles.account}>
            {linksOf(ACCOUNT_PARTS)}
            <span className={styles.user}>
              <span className={layout.visuallyHidden}>Conectado como </span>
              <strong>{user.username}</strong>
            </span>
            <button
              type="button"
              className={styles.leave}
              onClick={logout}
              disabled={leaving}
            >
              {leaving ? "Saindo…" : "Sair"}
            </button>
          </div>
        </div>
      </div>
    </header>
  );
}

// A part in tabs (the reports, the bot) is open in any of its addresses
function isOpen(part, pathname) {
  return (
    pathname === part.path ||
    (part.path !== "/" && pathname.startsWith(`${part.path}/`))
  );
}

function hrefOf(part, query) {
  const place = new URLSearchParams(
    (part.place ?? [])
      .map((name) => [name, [query[name]].flat()[0]])
      .filter(([, value]) => value),
  ).toString();

  return place ? `${part.path}?${place}` : part.path;
}
