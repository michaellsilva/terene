import Head from "next/head";
import Link from "next/link";
import { useRouter } from "next/router";
import { useEffect } from "react";
import AccountBar from "#components/account-bar.js";
import ForbiddenPage from "#components/forbidden-page.js";
import { countOf, formatInteger, formatMoment } from "#components/format.js";
import { Notice } from "#components/notice.js";
import controller from "#infra/controller.js";
import { ServiceError } from "#infra/errors.js";
import authorization from "#models/authorization.js";
import reading from "#models/reading.js";
import signature from "#models/signature.js";
import status from "#models/status.js";
import layout from "../styles/layout.module.css";
import report from "../styles/report.module.css";
import styles from "../styles/status.module.css";

// While the tab is open, the page reads its data again this often
const REFRESH_INTERVAL_MS = 10_000;
const RECENT_LIMIT = 10;
const DISPLAY_TIME_ZONE = "America/Sao_Paulo";

const WORKER_STATES = {
  live: { label: "Ligado", color: "#00b894" },
  quiet: { label: "Sem sinal", color: "#dc3c3d" },
  stopped: { label: "Desligado", color: "#9ba6a2" },
  never: { label: "Nunca ligado", color: "#9ba6a2" },
};

// Whether the worker is up, when the nightly reading runs, and how the latest readings and signature
// sweeps went, with the database next to them. The numbers of the readings and sweeps go through
// filterOutput, like in their routes: an account that sees some cities gets the counters of those.
export const getServerSideProps = controller.guardPage(
  "read:reading",
  loadProps,
  { system: null },
);

async function loadProps(_context, user) {
  try {
    const [database, worker, readings, sweeps] = await Promise.all([
      status.getStatus(),
      status.getWorker(),
      reading.findRecent(),
      signature.findRecent(),
    ]);

    return {
      props: {
        system: {
          updated_at: database.updated_at,
          database: authorization.filterOutput(user, "read:status", database)
            .dependencies.database,
          worker,
          readings: readings
            .slice(0, RECENT_LIMIT)
            .map((found) =>
              authorization.filterOutput(user, "read:reading", found),
            ),
          sweeps: sweeps
            .slice(0, RECENT_LIMIT)
            .map((found) =>
              authorization.filterOutput(user, "read:signature_sweep", found),
            ),
        },
        databaseError: null,
      },
    };
  } catch (error) {
    if (!(error instanceof ServiceError)) {
      throw error;
    }

    return {
      props: {
        system: null,
        databaseError: { message: error.message, action: error.action },
      },
    };
  }
}

export default function Status({ user, forbidden, ...props }) {
  if (forbidden) {
    return <ForbiddenPage user={user} title="Status" />;
  }

  return <StatusContent user={user} {...props} />;
}

function StatusContent({ user, system, databaseError }) {
  useRefresh();

  return (
    <>
      <Head>
        <title>Status</title>
      </Head>
      <main className={`${layout.page} ${layout.wide}`}>
        <AccountBar user={user} />
        <header className={layout.header}>
          <div>
            <p className={layout.back}>
              <Link href="/">Conferência de contratos</Link>
            </p>
            <h1 className={layout.title}>Status</h1>
            {system && (
              <p className={layout.position}>
                {`Atualizado em ${formatMoment(system.updated_at)}`}
              </p>
            )}
          </div>
        </header>

        {databaseError && (
          <Notice tone="critical">
            {`${databaseError.message} ${databaseError.action}`}
          </Notice>
        )}

        {system && (
          <>
            {system.worker.state !== "live" && (
              <Notice tone="warning">
                O worker não está respondendo. Enquanto ele estiver fora, nada é
                lido: as leituras e verificações pedidas esperam na fila e
                começam quando ele voltar.
              </Notice>
            )}

            <ul className={report.cards}>
              <WorkerCard worker={system.worker} now={system.updated_at} />
              <NightlyCard nightly={system.worker.nightly} />
              <DatabaseCard database={system.database} />
            </ul>

            <Readings readings={system.readings} now={system.updated_at} />
            <Sweeps sweeps={system.sweeps} now={system.updated_at} />
          </>
        )}
      </main>
    </>
  );
}

// Reads the page's data again while the tab is visible, keeping the scroll
function useRefresh() {
  const router = useRouter();

  useEffect(() => {
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") {
        router.replace(router.asPath, undefined, { scroll: false });
      }
    }, REFRESH_INTERVAL_MS);

    return () => clearInterval(timer);
  }, [router]);
}

function Card({ label, color, value, note }) {
  return (
    <li className={report.card}>
      <span className={report.cardLabel}>
        {color && (
          <span
            className={report.dot}
            style={{ backgroundColor: color }}
            aria-hidden="true"
          />
        )}
        {label}
      </span>
      <span className={report.cardValue}>{value}</span>
      {note && <span className={report.cardNote}>{note}</span>}
    </li>
  );
}

function WorkerCard({ worker, now }) {
  const state = WORKER_STATES[worker.state];

  return (
    <Card
      label="Worker"
      color={state.color}
      value={state.label}
      note={describeWorker(worker, now)}
    />
  );
}

// "desde 06/12 às 18h46 · último sinal há 12 s"
function describeWorker(worker, now) {
  if (worker.state === "live") {
    return `desde ${formatMoment(worker.started_at)} · último sinal há ${formatDuration(worker.heartbeat_at, now)}`;
  }

  if (worker.state === "quiet") {
    return `último sinal em ${formatMoment(worker.heartbeat_at)}`;
  }

  if (worker.state === "stopped") {
    return `desligado em ${formatMoment(worker.stopped_at)}`;
  }

  return "ainda não se conectou à fila";
}

// "3h00, todo dia" for the usual daily schedule; any other one as written
function NightlyCard({ nightly }) {
  if (!nightly) {
    return <Card label="Leitura automática" value="Desligada" />;
  }

  const daily = nightly.cron.trim().match(/^(\d{1,2}) (\d{1,2}) \* \* \*$/);
  const zone =
    nightly.time_zone === DISPLAY_TIME_ZONE
      ? "horário de Brasília"
      : nightly.time_zone;

  if (!daily) {
    return (
      <Card
        label="Leitura automática"
        value="Agendada"
        note={`${nightly.cron} · ${zone}`}
      />
    );
  }

  const [, minute, hour] = daily;

  return (
    <Card
      label="Leitura automática"
      value={`${Number(hour)}h${minute.padStart(2, "0")}`}
      note={`todo dia · ${zone}`}
    />
  );
}

function DatabaseCard({ database }) {
  return (
    <Card
      label="Banco de dados"
      value={formatInteger(database.opened_connections)}
      note={[
        `conexões abertas de ${formatInteger(database.max_connections)}`,
        database.version && `Postgres ${database.version}`,
      ]
        .filter(Boolean)
        .join(" · ")}
    />
  );
}

function Readings({ readings, now }) {
  return (
    <section className={report.section} aria-labelledby="readings-title">
      <h2 id="readings-title" className={report.sectionTitle}>
        Leituras
      </h2>
      {readings.length === 0 ? (
        <p className={report.muted}>Nenhuma leitura ainda.</p>
      ) : (
        <div className={report.tableScroll}>
          <table className={`${report.table} ${styles.table}`}>
            <thead>
              <tr>
                <th scope="col">Pedida em</th>
                <th scope="col">Situação</th>
                <th scope="col">Duração</th>
                <th scope="col">Contratos</th>
                <th scope="col">Chats lidos</th>
              </tr>
            </thead>
            <tbody>
              {readings.map((row) => (
                <tr key={row.id}>
                  <td>{formatMoment(row.created_at)}</td>
                  <td>
                    <Situation {...describeReading(row)} />
                  </td>
                  <td>{durationOf(row, endOfReading(row), now)}</td>
                  <td>
                    {row.contract_count === null
                      ? "–"
                      : formatInteger(row.contract_count)}
                  </td>
                  <td>{describeChats(row)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function Sweeps({ sweeps, now }) {
  return (
    <section className={report.section} aria-labelledby="sweeps-title">
      <h2 id="sweeps-title" className={report.sectionTitle}>
        Verificações de assinatura
      </h2>
      {sweeps.length === 0 ? (
        <p className={report.muted}>Nenhuma verificação ainda.</p>
      ) : (
        <div className={report.tableScroll}>
          <table className={`${report.table} ${styles.table}`}>
            <thead>
              <tr>
                <th scope="col">Pedida em</th>
                <th scope="col">Situação</th>
                <th scope="col">Duração</th>
                <th scope="col">Contratos</th>
                <th scope="col">Resolvidos pela lista</th>
                <th scope="col">Pedidos lidos</th>
                <th scope="col">Recusados</th>
              </tr>
            </thead>
            <tbody>
              {sweeps.map((row) => (
                <tr key={row.id}>
                  <td>{formatMoment(row.created_at)}</td>
                  <td>
                    <Situation {...describeSweep(row)} />
                  </td>
                  <td>{durationOf(row, row.finished_at, now)}</td>
                  <td>{countOrDash(row.contract_count)}</td>
                  <td>
                    {row.listed_count === null || row.target_count === null
                      ? "–"
                      : formatInteger(row.listed_count - row.target_count)}
                  </td>
                  <td>
                    {row.target_count === null
                      ? "–"
                      : `${formatInteger(row.checked_count)} de ${formatInteger(row.target_count)}`}
                  </td>
                  <td>
                    {row.target_count === null
                      ? "–"
                      : formatInteger(row.failed_count)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

// The situation of a row, with the error under it
function Situation({ label, tone, detail }) {
  return (
    <>
      <span className={styles[tone]}>{label}</span>
      {detail && <span className={styles.detail}>{detail}</span>}
    </>
  );
}

function describeReading(row) {
  if (row.status === "queued") {
    return { label: "Na fila", tone: "waiting" };
  }

  if (row.status === "running") {
    const cities = row.cities ?? [];
    const index = cities.findIndex((city) => city.status === "reading");

    return {
      label:
        index === -1 || cities.length < 2
          ? "Lendo a lista"
          : `Lendo a lista (cidade ${index + 1} de ${cities.length})`,
      tone: "running",
    };
  }

  if (row.status === "failed") {
    return { label: "Falhou", tone: "failed", detail: row.error?.message };
  }

  if (row.status === "mismatched") {
    return {
      label: "Não fechou",
      tone: "failed",
      detail: "Entraram ou saíram contratos da lista durante as passadas.",
    };
  }

  if (row.chat_total !== null && row.chat_finished_at === null) {
    return { label: "Lendo os chats", tone: "running" };
  }

  return {
    label: "Concluída",
    tone: "done",
    detail: row.chat_error?.message,
  };
}

function describeSweep(row) {
  if (row.status === "queued") {
    return { label: "Na fila", tone: "waiting" };
  }

  if (row.status === "running") {
    return {
      label: row.target_count === null ? "Lendo a lista" : "Lendo quem assinou",
      tone: "running",
    };
  }

  if (row.status === "failed") {
    return { label: "Falhou", tone: "failed", detail: row.error?.message };
  }

  return { label: "Concluída", tone: "done" };
}

// "224 de 224", with the failed ones apart
function describeChats(row) {
  if (row.chat_total === null) {
    return "–";
  }

  const read = `${formatInteger(row.chat_read)} de ${formatInteger(row.chat_total)}`;

  return row.chat_failed > 0
    ? `${read} (${countOf(row.chat_failed, "falhou", "falharam")})`
    : read;
}

// A reading goes on with the chats after its list. The chat counters go only to who sees its cities, but
// the end of the chats goes to everyone, so the duration is the same for all.
function endOfReading(row) {
  if (row.chat_finished_at) {
    return row.chat_finished_at;
  }

  return row.chat_total === null ? row.finished_at : null;
}

// From the start to the end, or to now while it runs
function durationOf(row, end, now) {
  if (!row.started_at) {
    return "–";
  }

  if (!end && row.status !== "running" && row.status !== "done") {
    return "–";
  }

  return formatDuration(row.started_at, end ?? now);
}

// "45 s", "12 min", "1 h 05 min"
function formatDuration(start, end) {
  const seconds = Math.max(
    0,
    Math.round((new Date(end) - new Date(start)) / 1000),
  );

  if (seconds < 60) {
    return `${seconds} s`;
  }

  const minutes = Math.round(seconds / 60);

  if (minutes < 60) {
    return `${minutes} min`;
  }

  return `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, "0")} min`;
}

function countOrDash(value) {
  return value === null || value === undefined ? "–" : formatInteger(value);
}
