import Link from "next/link";
import { useState } from "react";
import {
  AuthPage,
  Field,
  describeError,
  sendJson,
} from "#components/auth-form.js";
import { Notice } from "#components/notice.js";
import { NotFoundError, ServiceError } from "#infra/errors.js";
import passwordReset from "#models/password-reset.js";
import layout from "../../styles/layout.module.css";
import styles from "../../styles/auth.module.css";

// Opening the page only looks at the link; it is used when the new password is sent, so a mail
// scanner that opens it does not use it up
export async function getServerSideProps({ params }) {
  try {
    await passwordReset.findValid(params.token);
  } catch (error) {
    if (error instanceof NotFoundError) {
      return {
        props: { token: params.token, problem: describeError(error.toJSON()) },
      };
    }

    // Without the database the form shows anyway, and sending it says what happened
    if (!(error instanceof ServiceError)) {
      throw error;
    }
  }

  return { props: { token: params.token, problem: null } };
}

export default function ResetPassword({ token, problem: linkProblem }) {
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState(null);
  const [done, setDone] = useState(false);

  async function submit(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setSending(true);
    setProblem(null);

    const answer = await sendJson(
      `/api/v1/password-resets/${encodeURIComponent(token)}`,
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

  if (linkProblem) {
    return (
      <AuthPage
        title="Trocar senha"
        footer={<Link href="/recuperar-senha">Pedir um novo link</Link>}
      >
        <h1 className={styles.title}>Trocar senha</h1>
        <Notice tone="warning">{linkProblem}</Notice>
      </AuthPage>
    );
  }

  if (done) {
    return (
      <AuthPage
        title="Trocar senha"
        footer={<Link href="/login">Ir para o login</Link>}
      >
        <h1 className={styles.title}>Trocar senha</h1>
        <Notice tone="success">
          Senha trocada. Entre com a senha nova; as sessões abertas com a antiga
          foram encerradas.
        </Notice>
      </AuthPage>
    );
  }

  return (
    <AuthPage
      title="Trocar senha"
      footer={<Link href="/login">Voltar para o login</Link>}
    >
      <h1 className={styles.title}>Trocar senha</h1>
      <p className={styles.lead}>Escolha a senha nova da sua conta.</p>

      {problem && <Notice tone="critical">{problem}</Notice>}

      <form className={styles.form} onSubmit={submit}>
        <Field
          label="Senha nova"
          name="password"
          type="password"
          autoComplete="new-password"
          minLength={8}
          maxLength={128}
          hint="Pelo menos 8 caracteres."
        />
        <button
          type="submit"
          className={`${layout.button} ${styles.submit}`}
          disabled={sending}
        >
          {sending ? "Trocando…" : "Trocar senha"}
        </button>
      </form>
    </AuthPage>
  );
}
