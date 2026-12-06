import Head from "next/head";
import Link from "next/link";
import AccountBar from "#components/account-bar.js";
import { Notice } from "#components/notice.js";
import layout from "../styles/layout.module.css";

// A screen the logged-in user has no permission for
export default function ForbiddenPage({ user, title }) {
  return (
    <>
      <Head>
        <title>{`Terene · ${title}`}</title>
      </Head>
      <main className={layout.page}>
        <AccountBar user={user} />
        <header className={layout.header}>
          <div>
            <p className={layout.back}>
              <Link href="/">Conferência de contratos</Link>
            </p>
            <h1 className={layout.title}>{title}</h1>
          </div>
        </header>
        <Notice tone="warning">
          Sua conta não tem permissão para ver esta tela. Peça a um
          administrador do Terene.
        </Notice>
      </main>
    </>
  );
}
