import { useRouter } from "next/router";
import { useState } from "react";
import layout from "../styles/layout.module.css";

// Top of every screen behind the login: who is logged in, and the way out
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
