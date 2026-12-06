import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { AuthPage, describeError, sendJson } from "#components/auth-form.js";
import { Notice } from "#components/notice.js";
import styles from "../../../styles/auth.module.css";

export function getServerSideProps({ params }) {
  return { props: { token: params.token } };
}

// The page of the link in the activation email. It activates from the browser, so a mail scanner
// that only opens the link does not use it up.
export default function Activate({ token }) {
  const [state, setState] = useState({ phase: "activating" });
  const started = useRef(false);

  useEffect(() => {
    if (started.current) {
      return;
    }

    started.current = true;
    sendJson(`/api/v1/activations/${encodeURIComponent(token)}`, "PATCH").then(
      (answer) =>
        setState(
          answer.ok
            ? { phase: "done" }
            : { phase: "failed", text: describeError(answer.body) },
        ),
    );
  }, [token]);

  return (
    <AuthPage
      title="Ativar conta"
      footer={
        state.phase === "activating" ? null : (
          <Link href="/login">Ir para o login</Link>
        )
      }
    >
      <h1 className={styles.title}>Ativar conta</h1>
      {state.phase === "activating" && (
        <Notice tone="info">Ativando sua conta…</Notice>
      )}
      {state.phase === "done" && (
        <Notice tone="success">
          Conta ativada. Agora é só entrar com seu email e senha.
        </Notice>
      )}
      {state.phase === "failed" && <Notice tone="warning">{state.text}</Notice>}
    </AuthPage>
  );
}
