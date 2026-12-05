import Head from "next/head";
import { useRouter } from "next/router";
import cookies from "#infra/cookies.js";
import session from "#models/session.js";

const ROLE_LABELS = {
  admin: "administrador",
  user: "usuário",
};

export default function Home({ user }) {
  const router = useRouter();

  async function signOut() {
    await fetch("/api/v1/sessions", { method: "DELETE" });
    // Runs getServerSideProps again, now without the session
    await router.replace("/");
  }

  return (
    <>
      <Head>
        <title>Terene</title>
      </Head>
      <main>
        <h1>Terene</h1>
        {user ? (
          <>
            <p>{`Olá, ${user.name}. Você entrou como ${ROLE_LABELS[user.role]}.`}</p>
            <button type="button" onClick={signOut}>
              Sair
            </button>
          </>
        ) : (
          // A full page navigation: the API route answers with a redirect to Google
          <form action="/api/v1/sessions/google">
            <button type="submit">Entrar com Google</button>
          </form>
        )}
      </main>
    </>
  );
}

export async function getServerSideProps({ req }) {
  const user = await session.findUserByToken(
    req.cookies[cookies.names.session],
  );

  return {
    props: {
      user: user ? { name: user.name, role: user.role } : null,
    },
  };
}
