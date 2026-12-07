import Link from "next/link";
import { useState } from "react";
import {
  AuthPage,
  Field,
  describeError,
  sendJson,
} from "#components/auth-form.js";
import { Notice } from "#components/notice.js";
import layout from "../../../styles/layout.module.css";
import styles from "../../../styles/auth.module.css";

export function getServerSideProps({ params }) {
  return { props: { token: params.token } };
}

// The page of the link in the activation email. It asks for the password chosen at sign-up, so a mail
// scanner that opens the link does not use it up, and whoever signs up with someone else's email cannot
// get that person to activate the account by clicking it.
export default function Activate({ token }) {
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState(null);
  const [done, setDone] = useState(false);

  async function submit(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setSending(true);
    setProblem(null);

    const answer = await sendJson(
      `/api/v1/activations/${encodeURIComponent(token)}`,
      "PATCH",
      { password: form.get("password") },
    );

    if (answer.ok) {
      setDone(true);
    } else {
      setProblem(describeError(answer.body));
    }

    setSending(false);
  }

  if (done) {
    return (
      <AuthPage
        title="Ativar conta"
        footer={<Link href="/login">Ir para o login</Link>}
      >
        <h1 className={styles.title}>Ativar conta</h1>
        <Notice tone="success">
          Conta ativada. Agora é só entrar com seu email e senha.
        </Notice>
      </AuthPage>
    );
  }

  return (
    <AuthPage
      title="Ativar conta"
      footer={<Link href="/login">Ir para o login</Link>}
    >
      <h1 className={styles.title}>Ativar conta</h1>
      <p className={styles.lead}>
        Digite a senha que você escolheu no cadastro.
      </p>

      {problem && <Notice tone="warning">{problem}</Notice>}

      <form className={styles.form} onSubmit={submit}>
        <Field
          label="Senha"
          name="password"
          type="password"
          autoComplete="current-password"
        />
        <button
          type="submit"
          className={`${layout.button} ${styles.submit}`}
          disabled={sending}
        >
          {sending ? "Ativando…" : "Ativar conta"}
        </button>
      </form>
    </AuthPage>
  );
}
