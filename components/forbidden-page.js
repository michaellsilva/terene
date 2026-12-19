import Head from "next/head";
import { Notice } from "#components/notice.js";
import TopBar from "#components/top-bar.js";
import layout from "../styles/layout.module.css";

// A screen the logged-in user has no permission for
export default function ForbiddenPage({ user, title }) {
  return (
    <>
      <Head>
        <title>{`Terene · ${title}`}</title>
      </Head>
      <TopBar user={user} />
      <main className={`${layout.page} ${layout.wide}`}>
        <header className={layout.header}>
          <div>
            <h1 className={layout.title}>{title}</h1>
          </div>
        </header>
        <Notice tone="warning">
          Sua conta não tem permissão para ver esta tela. Peça a um
          administrador.
        </Notice>
      </main>
    </>
  );
}
