import Link from "next/link";
import { useState } from "react";
import {
  AuthPage,
  Field,
  describeError,
  sendJson,
} from "#components/auth-form.js";
import { Notice } from "#components/notice.js";
import layout from "../../styles/layout.module.css";
import styles from "../../styles/auth.module.css";

// "Forgot my password": asks for the email and says the same thing whether it has an account or not
export default function ForgotPassword() {
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState(null);
  const [sentTo, setSentTo] = useState(null);

  async function submit(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setSending(true);
    setProblem(null);

    const answer = await sendJson("/api/v1/password-resets", "POST", {
      email: form.get("email"),
    });

    if (answer.ok) {
      setSentTo(answer.body.email);
    } else {
      setProblem(describeError(answer.body));
    }

    setSending(false);
  }

  if (sentTo) {
    return (
      <AuthPage
        title="Esqueci a senha"
        footer={<Link href="/login">Ir para o login</Link>}
      >
        <h1 className={styles.title}>Confira seu email</h1>
        <p className={styles.lead}>
          {`Se houver uma conta com ${sentTo}, enviamos para ele um link para criar uma senha nova. O link vale por 1 hora.`}
        </p>
      </AuthPage>
    );
  }

  return (
    <AuthPage
      title="Esqueci a senha"
      footer={
        <>
          Lembrou a senha? <Link href="/login">Entrar</Link>
        </>
      }
    >
      <h1 className={styles.title}>Esqueci a senha</h1>
      <p className={styles.lead}>
        Informe o email da sua conta. Enviamos um link para criar uma senha
        nova.
      </p>

      {problem && <Notice tone="critical">{problem}</Notice>}

      <form className={styles.form} onSubmit={submit}>
        <Field label="Email" name="email" type="email" autoComplete="email" />
        <button
          type="submit"
          className={`${layout.button} ${styles.submit}`}
          disabled={sending}
        >
          {sending ? "Enviando…" : "Enviar link"}
        </button>
      </form>
    </AuthPage>
  );
}
