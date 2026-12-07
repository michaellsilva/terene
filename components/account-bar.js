import Link from "next/link";
import { useRouter } from "next/router";
import { useState } from "react";
import authorization from "#models/authorization.js";
import layout from "../styles/layout.module.css";

// Top of every screen behind the login: who is logged in, the status page, the users page for
// administrators, and the way out
export default function AccountBar({ user }) {
  const router = useRouter();
  const [leaving, setLeaving] = useState(false);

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

  return (
    <div className={layout.account}>
      <span>
        Conectado como <strong>{user.username}</strong>
      </span>
      {authorization.can(user, "read:reading") && (
        <Link href="/status" className={layout.linkButton}>
          Status
        </Link>
      )}
      {authorization.can(user, "read:user:others") && (
        <Link href="/usuarios" className={layout.linkButton}>
          Usuários
        </Link>
      )}
      <button
        type="button"
        className={layout.linkButton}
        onClick={logout}
        disabled={leaving}
      >
        {leaving ? "Saindo…" : "Sair"}
      </button>
    </div>
  );
}
