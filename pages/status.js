import Head from "next/head";
import { useRouter } from "next/router";
import { useEffect, useState } from "react";
import ForbiddenPage from "#components/forbidden-page.js";
import { countOf, formatInteger, formatMoment } from "#components/format.js";
import { Notice } from "#components/notice.js";
import TopBar from "#components/top-bar.js";
import controller from "#infra/controller.js";
import { ServiceError } from "#infra/errors.js";
import authorization from "#models/authorization.js";
import reading from "#models/reading.js";
import signature from "#models/signature.js";
import sourceLimit from "#models/source-limit.js";
import status from "#models/status.js";
import workerPause from "#models/worker-pause.js";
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

// Whether the worker is up, when the nightly reading runs, how much of the day's limits of requests to
// the source system went, and how the latest readings and signature sweeps went, with the database next
// to them. The numbers of the readings and sweeps go through
// filterOutput, like in their routes: an account that sees some cities gets the counters of those.
export const getServerSideProps = controller.guardPage(
  "read:reading",
  loadProps,
  { system: null },
);

async function loadProps(_context, user) {
  try {
    const [database, worker, readings, sweeps, pause, limits] =
      await Promise.all([
        status.getStatus(),
        status.getWorker(),
        reading.findRecent(),
        signature.findRecent(),
        workerPause.current(),
        sourceLimit.today(),
      ]);

    return {
      props: {
        system: {
          updated_at: database.updated_at,
          database: authorization.filterOutput(user, "read:status", database)
            .dependencies.database,
          worker,
          pause,
          limits,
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
  const canPause = authorization.can(user, "update:worker");

  return (
    <>
      <Head>
        <title>Status</title>
      </Head>
      <TopBar user={user} />
      <main className={`${layout.page} ${layout.wide}`}>
        <header className={layout.header}>
          <div>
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
            <PanicButton pause={system.pause} canPause={canPause} />

            {system.worker.state !== "live" && (
              <Notice tone="warning">
                O worker não está respondendo. Enquanto ele estiver fora, nada é
                lido: as leituras e verificações pedidas esperam na fila e
                começam quando ele voltar.
              </Notice>
            )}

            <ul className={`${report.cards} ${styles.cards}`}>
              <WorkerCard
                worker={system.worker}
                pause={system.pause}
                now={system.updated_at}
              />
              <NightlyCard nightly={system.worker.nightly} />
              <LaunchRoundCard launchRound={system.worker.launch_round} />
              <QueueRoundCard queueRound={system.worker.queue_round} />
              {system.limits.map((limit) => (
                <LimitCard key={limit.kind} {...limit} />
              ))}
              <DatabaseCard database={system.database} />
            </ul>

            <Readings readings={system.readings} now={system.updated_at} />
            <Sweeps
              sweeps={system.sweeps}
              names={cityNames(system.readings)}
              now={system.updated_at}
            />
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
      <span className={`${report.cardValue} ${styles.value}`}>{value}</span>
      {note && <span className={report.cardNote}>{note}</span>}
    </li>
  );
}

// The panic button: stops at once everything the Terene asks of the source system, and turns it back
// on. Stopped, the page says so to everyone who sees it; only an administrator presses it.
function PanicButton({ pause, canPause }) {
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState(null);

  async function send(method) {
    setSending(true);
    setError(null);

    try {
      const response = await fetch("/api/v1/worker-pause", { method });
      const body = await response.json();

      if (!response.ok) {
        setError(body);
        return;
      }

      setConfirming(false);
      await router.replace(router.asPath, undefined, { scroll: false });
    } catch {
      setError({ message: "O servidor do Terene não respondeu." });
    } finally {
      setSending(false);
    }
  }

  const failure = error && (
    <p className={styles.panicError} role="alert">
      {`${error.message} ${error.action ?? ""}`.trim()}
    </p>
  );

  if (pause.paused) {
    return (
      <section className={styles.panic} aria-labelledby="panic-title">
        <div>
          <h2 id="panic-title" className={styles.panicTitle}>
            Worker parado
          </h2>
          <p className={styles.panicNote}>
            {`Parado${pause.paused_by ? ` por ${pause.paused_by}` : ""} em ${formatMoment(pause.paused_at)}. Nada vai para o sistema de origem: as rodadas agendadas são puladas, e o que for pedido termina com falha até alguém ligar o worker de novo.`}
          </p>
          {failure}
        </div>
        {canPause && (
          <button
            type="button"
            className={layout.button}
            disabled={sending}
            onClick={() => send("DELETE")}
          >
            {sending ? "Ligando…" : "Ligar o worker"}
          </button>
        )}
      </section>
    );
  }

  if (!canPause) {
    return null;
  }

  return (
    <section className={styles.panic} aria-labelledby="panic-title">
      <div>
        <h2 id="panic-title" className={styles.panicTitle}>
          Botão de pânico
        </h2>
        <p className={styles.panicNote}>
          Para na hora tudo o que o Terene pede ao sistema de origem: leituras,
          chats, assinaturas, bot e ações. O que estiver rodando para antes do
          próximo pedido. Para voltar, é só ligar aqui mesmo.
          {pause.resumed_at &&
            ` Última parada: ${formatMoment(pause.paused_at)}${pause.paused_by ? `, por ${pause.paused_by}` : ""}; ligado de novo em ${formatMoment(pause.resumed_at)}${pause.resumed_by ? `, por ${pause.resumed_by}` : ""}.`}
        </p>
        {failure}
      </div>
      {confirming ? (
        <div className={styles.panicActions}>
          <button
            type="button"
            className={styles.panicButton}
            disabled={sending}
            onClick={() => send("POST")}
          >
            {sending ? "Parando…" : "Parar agora"}
          </button>
          <button
            type="button"
            className={layout.secondaryButton}
            disabled={sending}
            onClick={() => setConfirming(false)}
          >
            Cancelar
          </button>
        </div>
      ) : (
        <button
          type="button"
          className={styles.panicButton}
          onClick={() => setConfirming(true)}
        >
          Parar o worker
        </button>
      )}
    </section>
  );
}

function WorkerCard({ worker, pause, now }) {
  if (pause.paused && worker.state === "live") {
    return (
      <Card
        label="Worker"
        color="#dc3c3d"
        value="Parado"
        note={`pelo botão de pânico em ${formatMoment(pause.paused_at)} · último sinal há ${formatDuration(worker.heartbeat_at, now)}`}
      />
    );
  }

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

// "A cada 30 min, das 7h às 21h30" for the usual schedule; any other one as written. It reads only the
// cities in their launch, and does nothing without one.
function LaunchRoundCard({ launchRound }) {
  if (!launchRound) {
    return <Card label="Rodada do lançamento" value="Desligada" />;
  }

  const zone =
    launchRound.time_zone === DISPLAY_TIME_ZONE
      ? "horário de Brasília"
      : launchRound.time_zone;
  const halfHours = launchRound.cron
    .trim()
    .match(/^(?:0,30|\*\/30) (\d{1,2})-(\d{1,2}) \* \* \*$/);

  return halfHours ? (
    <Card
      label="Rodada do lançamento"
      value="A cada 30 min"
      note={`das ${Number(halfHours[1])}h às ${Number(halfHours[2])}h30 · só as cidades em lançamento · ${zone}`}
    />
  ) : (
    <Card
      label="Rodada do lançamento"
      value="Agendada"
      note={`${launchRound.cron} · só as cidades em lançamento · ${zone}`}
    />
  );
}

// "A cada hora, das 8h15 às 18h15, em dias úteis" for the usual schedule; any other one as written
function QueueRoundCard({ queueRound }) {
  if (!queueRound) {
    return <Card label="Fila de conferência" value="Desligada" />;
  }

  const zone =
    queueRound.time_zone === DISPLAY_TIME_ZONE
      ? "horário de Brasília"
      : queueRound.time_zone;
  const hourly = queueRound.cron
    .trim()
    .match(/^(\d{1,2}) (\d{1,2})-(\d{1,2}) \* \* (\*|1-5)$/);

  if (!hourly) {
    return (
      <Card
        label="Fila de conferência"
        value="Agendada"
        note={`${queueRound.cron} · ${zone}`}
      />
    );
  }

  const [, minute, first, last, weekdays] = hourly;
  const at = (hour) => `${Number(hour)}h${minute.padStart(2, "0")}`;
  // The round skips the national holidays whatever the schedule
  const days =
    weekdays === "1-5" ? "em dias úteis" : "todos os dias, menos feriados";

  return (
    <Card
      label="Fila de conferência"
      value="A cada hora"
      note={`das ${at(first)} às ${at(last)}, ${days} · ${zone}`}
    />
  );
}

// How much of a day's limit of one costly kind of request went today. The rounds stop at their share,
// and the rest is for one contract at a time.
const LIMITS = {
  signature_detail: {
    label: "Assinaturas hoje",
    rounds: "nas verificações",
    rest: "no menu e no bot",
  },
  registration: {
    label: "Cadastros hoje",
    rounds: "na auditoria",
    rest: "no bot",
  },
  // All of it is the rounds'
  daytime_registration: {
    label: "Auditoria de dia",
    note: "consultas de cadastro ao sistema de origem, à parte das outras",
  },
  bot_contract: {
    label: "Contratos do bot hoje",
    note: "assumidos pelo bot no sistema de origem",
  },
};

function LimitCard({ kind, used, limit, rounds }) {
  const texts = LIMITS[kind];

  return (
    <Card
      label={texts.label}
      color={used >= limit ? "#dc3c3d" : null}
      value={
        <>
          {formatInteger(used)}
          <span className={styles.limitOf}>
            {` de ${formatInteger(limit)}`}
          </span>
        </>
      }
      note={
        texts.rest
          ? `consultas ao sistema de origem · até ${formatInteger(rounds)} ${texts.rounds}, o resto ${texts.rest}`
          : texts.note
      }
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
                  <td>
                    {formatMoment(row.created_at)}
                    <OnlyCities
                      codes={row.only_cities}
                      names={cityNames([row])}
                    />
                  </td>
                  <td>
                    <Situation {...describeReading(row)} />
                  </td>
                  <td>{durationOf(row, endOfReading(row), now)}</td>
                  <td>{countOrDash(contractsRead(row))}</td>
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

function Sweeps({ sweeps, names, now }) {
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
                  <td>
                    {formatMoment(row.created_at)}
                    <OnlyCities codes={row.only_cities} names={names} />
                  </td>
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
                  <td>{describeRead(row)}</td>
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

// Under the time of a reading or a sweep of the launch round: the cities it read. A city the account does
// not see has no name.
function OnlyCities({ codes, names }) {
  if (!codes) {
    return null;
  }

  const named = codes.map((code) => names.get(code)).filter(Boolean);
  const text =
    named.length === codes.length
      ? `Só ${named.join(", ")}`
      : `Só ${countOf(codes.length, "cidade", "cidades")}`;

  return <span className={styles.detail}>{text}</span>;
}

// The name of each city the readings name, by its code
function cityNames(readings) {
  return new Map(
    readings
      .flatMap((row) => row.cities ?? [])
      .filter((city) => city.name)
      .map((city) => [city.code, city.name]),
  );
}

// The contracts a reading read: a reading of the launch round takes in the other cities as they were,
// and those are not counted here
function contractsRead(row) {
  if (!row.only_cities || row.contract_count === null || !row.cities) {
    return row.contract_count;
  }

  const read = row.cities.filter((city) => !city.carried);

  return read.every((city) => Number.isInteger(city.contract_count))
    ? read.reduce((sum, city) => sum + city.contract_count, 0)
    : null;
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

// "240 de 410 (170 para amanhã)": the requests left at the sweeps' share of the day's limit apart
function describeRead(row) {
  if (row.target_count === null) {
    return "–";
  }

  const read = `${formatInteger(row.checked_count)} de ${formatInteger(row.target_count)}`;

  return row.waiting_count > 0
    ? `${read} (${formatInteger(row.waiting_count)} para amanhã)`
    : read;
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
