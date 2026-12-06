import Head from "next/head";
import styles from "../styles/auth.module.css";

// The frame of the screens before the login: the app's name, a card and a line below it
export function AuthPage({ title, children, footer }) {
  return (
    <>
      <Head>
        <title>{`Terene · ${title}`}</title>
      </Head>
      <main className={styles.page}>
        <p className={styles.brand}>Terene · Conferência de contratos</p>
        <div className={styles.card}>{children}</div>
        {footer && <p className={styles.footer}>{footer}</p>}
      </main>
    </>
  );
}

export function Field({ label, hint, ...input }) {
  return (
    <label className={styles.field}>
      {label}
      <input className={styles.input} required {...input} />
      {hint && <span className={styles.hint}>{hint}</span>}
    </label>
  );
}

// Sends the form's fields as JSON; gives back the answer's body and whether it worked
export async function sendJson(url, method, body) {
  try {
    const response = await fetch(url, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const answer = await response.json();
    return { ok: response.ok, status: response.status, body: answer };
  } catch {
    return {
      ok: false,
      status: 0,
      body: {
        message: "O servidor do Terene não respondeu.",
        action: "Tente de novo em instantes.",
      },
    };
  }
}

export function describeError(body) {
  return [body?.message, body?.action].filter(Boolean).join(" ");
}
