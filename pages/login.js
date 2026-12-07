import Link from "next/link";
import { useRouter } from "next/router";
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
import layout from "../styles/layout.module.css";
import styles from "../styles/auth.module.css";

export async function getServerSideProps({ req, query }) {
  const next = safeNext(query.next);

  try {
    // Someone already logged in goes straight on
    if (await session.findValidByToken(req.cookies?.session_id)) {
      return { redirect: { destination: next, permanent: false } };
    }
  } catch (error) {
    if (!(error instanceof ServiceError)) {
      throw error;
    }
  }

  return { props: { next } };
}

export default function Login({ next }) {
  const router = useRouter();
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState(null);

  async function submit(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setSending(true);
    setProblem(null);

    const answer = await sendJson("/api/v1/sessions", "POST", {
      email: form.get("email"),
      password: form.get("password"),
    });

    if (answer.ok) {
      await router.replace(next);
      return;
    }

    // 403: the account still waits for activation, and a new link went out
    setProblem({
      tone: answer.status === 403 ? "warning" : "critical",
      text: describeError(answer.body),
    });
    setSending(false);
  }

  return (
    <AuthPage
      title="Entrar"
      footer={
        <>
          Ainda não tem conta? <Link href="/cadastro">Criar conta</Link>
        </>
      }
    >
      <h1 className={styles.title}>Entrar</h1>
      <p className={styles.lead}>Use o email e a senha da sua conta.</p>

      {problem && <Notice tone={problem.tone}>{problem.text}</Notice>}

      <form className={styles.form} onSubmit={submit}>
        <Field label="Email" name="email" type="email" autoComplete="email" />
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
          {sending ? "Entrando…" : "Entrar"}
        </button>
      </form>
      <p className={styles.aside}>
        <Link href="/recuperar-senha">Esqueci a senha</Link>
      </p>
    </AuthPage>
  );
}

// Only a path of this app: "/contratos?status=pending", never another site. The path is read the way
// the browser reads it, which drops tabs and line breaks and takes "\" for "/": "/\t/other.site" is
// "//other.site" to the browser, and "/.//other.site" turns into it once its dots are resolved.
const THIS_APP = "http://terene.invalid";

function safeNext(value) {
  const next = Array.isArray(value) ? value[0] : value;

  if (typeof next !== "string" || !next.startsWith("/")) {
    return "/";
  }

  const url = URL.parse(next, THIS_APP);
  const path = url && `${url.pathname}${url.search}${url.hash}`;

  return url?.origin === THIS_APP && !path.startsWith("//") ? path : "/";
}
