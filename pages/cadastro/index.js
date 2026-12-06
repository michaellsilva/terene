import Link from "next/link";
import { useState } from "react";
import {
  AuthPage,
  Field,
  describeError,
  sendJson,
} from "#components/auth-form.js";
import { Notice } from "#components/notice.js";
import { ServiceError } from "#infra/errors.js";
import session from "#models/session.js";
import layout from "../../styles/layout.module.css";
import styles from "../../styles/auth.module.css";

export async function getServerSideProps({ req }) {
  try {
    if (await session.findValidByToken(req.cookies?.session_id)) {
      return { redirect: { destination: "/", permanent: false } };
    }
  } catch (error) {
    if (!(error instanceof ServiceError)) {
      throw error;
    }
  }

  // The domains accepted for sign-up, to say which email to use
  const domains = (process.env.AUTH_ALLOWED_EMAIL_DOMAINS ?? "")
    .split(",")
    .map((domain) => domain.trim().replace(/^@/, ""))
    .filter(Boolean);

  return { props: { domains } };
}

export default function SignUp({ domains }) {
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState(null);
  const [sentTo, setSentTo] = useState(null);

  async function submit(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setSending(true);
    setProblem(null);

    const answer = await sendJson("/api/v1/users", "POST", {
      username: form.get("username"),
      email: form.get("email"),
      password: form.get("password"),
    });

    if (answer.ok) {
      setSentTo(String(form.get("email")).trim().toLowerCase());
    } else {
      setProblem(describeError(answer.body));
    }

    setSending(false);
  }

  if (sentTo) {
    return (
      <AuthPage
        title="Criar conta"
        footer={<Link href="/login">Ir para o login</Link>}
      >
        <h1 className={styles.title}>Confira seu email</h1>
        <p className={styles.lead}>
          {`Enviamos um link de ativação para ${sentTo}. Clique nele para ativar a conta; ele vale por 24 horas. Depois é só entrar com seu email e senha.`}
        </p>
      </AuthPage>
    );
  }

  return (
    <AuthPage
      title="Criar conta"
      footer={
        <>
          Já tem conta? <Link href="/login">Entrar</Link>
        </>
      }
    >
      <h1 className={styles.title}>Criar conta</h1>
      <p className={styles.lead}>
        Você recebe um link por email para ativar a conta.
      </p>

      {problem && <Notice tone="critical">{problem}</Notice>}

      <form className={styles.form} onSubmit={submit}>
        <Field
          label="Nome de usuário"
          name="username"
          autoComplete="username"
          minLength={3}
          maxLength={30}
          pattern="[A-Za-z0-9_.\-]{3,30}"
          hint="De 3 a 30 caracteres: letras sem acento, números, ponto, hífen ou sublinhado."
        />
        <Field
          label="Email"
          name="email"
          type="email"
          autoComplete="email"
          hint={
            domains.length > 0
              ? `Use o seu email da empresa (${domains.map((domain) => `@${domain}`).join(", ")}).`
              : "Use o seu email da empresa."
          }
        />
        <Field
          label="Senha"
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
          {sending ? "Criando…" : "Criar conta"}
        </button>
      </form>
    </AuthPage>
  );
}
