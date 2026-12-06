import Head from "next/head";
import Link from "next/link";
import { useRouter } from "next/router";
import { useEffect, useState } from "react";
import {
  countOf,
  formatInteger,
  formatMoment,
  listNames,
} from "#components/format.js";
import AccountBar from "#components/account-bar.js";
import ForbiddenPage from "#components/forbidden-page.js";
import { Notice } from "#components/notice.js";
import controller from "#infra/controller.js";
import { ServiceError } from "#infra/errors.js";
import authorization from "#models/authorization.js";
import contractStatus from "#models/contract-status.js";
import reviewSheet from "#models/review-sheet.js";
import layout from "../styles/layout.module.css";
import styles from "../styles/sheet.module.css";

const POLL_INTERVAL_MS = 1_000;
// A comparison still queued after this long means the worker is probably off
const QUEUE_HINT_MS = 10_000;

// Only for a logged-in user with "read:sheet_sync"
export const getServerSideProps = controller.guardPage(
  "read:sheet_sync",
  loadProps,
  { overview: null },
);

async function loadProps() {
  try {
    const overview = await reviewSheet.getOverview();
    return { props: { overview, databaseError: null } };
  } catch (error) {
    if (!(error instanceof ServiceError)) {
      throw error;
    }

    return {
      props: {
        overview: null,
        databaseError: { message: error.message, action: error.action },
      },
    };
  }
}

export default function ReviewSheet({ user, forbidden, ...props }) {
  if (forbidden) {
    return <ForbiddenPage user={user} title="Planilha da 2ª conferência" />;
  }

  return <ReviewSheetContent user={user} {...props} />;
}

function ReviewSheetContent({ user, overview, databaseError }) {
  const router = useRouter();
  const [activeSync, setActiveSync] = useState(() =>
    isRunning(overview?.latestSync) ? overview.latestSync : null,
  );
  const [queueHint, setQueueHint] = useState(false);
  const [requesting, setRequesting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [requestError, setRequestError] = useState(null);

  // Follows the comparison in progress and reloads the page data when it ends
  useEffect(() => {
    if (!activeSync) {
      return undefined;
    }

    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const response = await fetch(`/api/v1/sheet-syncs/${activeSync.id}`);

        if (!response.ok) {
          throw new Error(`Sheet sync returned ${response.status}`);
        }

        const current = await response.json();

        if (cancelled) {
          return;
        }

        if (isRunning(current)) {
          setQueueHint(
            current.status === "queued" &&
              Date.now() - Date.parse(current.created_at) > QUEUE_HINT_MS,
          );
          setActiveSync(current);
          return;
        }

        // The buttons stay busy until the new result arrives, so it never shows next to the old one
        setActiveSync(null);
        setQueueHint(false);
        setRefreshing(true);
        router
          .replace(router.asPath, undefined, { scroll: false })
          .finally(() => setRefreshing(false));
      } catch {
        // Tries again on the next tick
        if (!cancelled) {
          setActiveSync((previous) => previous && { ...previous });
        }
      }
    }, POLL_INTERVAL_MS);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [activeSync, router]);

  async function requestSync(body) {
    setRequesting(true);
    setRequestError(null);

    try {
      const response = await fetch("/api/v1/sheet-syncs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const responseBody = await response.json();

      if (response.ok) {
        setActiveSync(responseBody);
      } else {
        setRequestError(responseBody);
      }
    } catch {
      setRequestError({
        message: "O servidor do Terene não respondeu.",
        action: "Confira se o npm run dev está rodando.",
      });
    } finally {
      setRequesting(false);
    }
  }

  const settings = overview?.settings ?? null;
  const latestSync = overview?.latestSync ?? null;
  const latestResult = overview?.latestResult ?? null;
  const latestReading = overview?.latestReading ?? null;
  const busy = requesting || refreshing || activeSync !== null;
  const ready = Boolean(settings?.configured && latestReading);

  return (
    <>
      <Head>
        <title>Terene · Planilha da 2ª conferência</title>
      </Head>
      <main className={layout.page}>
        <AccountBar user={user} />
        <header className={layout.header}>
          <div>
            <p className={layout.back}>
              <Link href="/">Conferência de contratos</Link>
            </p>
            <h1 className={layout.title}>Planilha da 2ª conferência</h1>
            <p className={layout.position}>
              {describeTarget(settings, latestReading)}
            </p>
          </div>
          <button
            type="button"
            className={layout.button}
            onClick={() => requestSync({ mode: "simulation" })}
            disabled={busy || !ready}
          >
            {busy ? "Comparando…" : "Simular"}
          </button>
        </header>

        {databaseError && (
          <Notice tone="critical">
            {`${databaseError.message} ${databaseError.action}`}
          </Notice>
        )}

        {settings && !settings.configured && (
          <Notice tone="warning">{describeMissing(settings.missing)}</Notice>
        )}

        {settings?.configured && !latestReading && (
          <Notice tone="warning">
            Ainda não há leitura concluída para comparar. Clique em Ler agora na
            conferência de contratos e volte aqui.
          </Notice>
        )}

        {requestError && (
          <Notice tone="critical">
            {`Não deu para pedir a comparação. ${requestError.message} ${requestError.action}`}
          </Notice>
        )}

        {activeSync ? (
          <Progress sync={activeSync} queueHint={queueHint} />
        ) : (
          <LatestOutcome
            latestSync={latestSync}
            hasResult={latestResult !== null}
          />
        )}

        {latestResult ? (
          <Result
            key={latestResult.id}
            result={latestResult}
            latestReading={latestReading}
            canWrite={ready && !busy}
            mayWrite={authorization.can(user, "write:review_sheet")}
            onWrite={() =>
              requestSync({ mode: "write", simulation_id: latestResult.id })
            }
          />
        ) : (
          !databaseError && (
            <div className={layout.empty}>
              <p>
                Nenhuma simulação ainda. Clique em Simular para comparar a
                planilha com a última leitura, sem gravar nada.
              </p>
            </div>
          )
        )}
      </main>
    </>
  );
}

function Progress({ sync, queueHint }) {
  if (sync.status === "running") {
    return (
      <Notice tone="info">
        {sync.mode === "write"
          ? "Gravando na planilha."
          : "Comparando a planilha com a última leitura."}
      </Notice>
    );
  }

  return (
    <Notice tone="info">
      {queueHint
        ? "A comparação ainda está na fila. O worker está ligado? O npm run dev liga o Next e o worker juntos."
        : `${sync.mode === "write" ? "Gravação" : "Simulação"} na fila.`}
    </Notice>
  );
}

function LatestOutcome({ latestSync, hasResult }) {
  if (latestSync?.status !== "failed") {
    return null;
  }

  const what = latestSync.mode === "write" ? "A gravação" : "A simulação";
  const previous = hasResult
    ? " O resultado abaixo é o da última comparação concluída."
    : "";

  return (
    <Notice tone="critical">
      {`${what} de ${formatMoment(latestSync.created_at)} falhou. ${latestSync.error?.message ?? ""} ${latestSync.error?.action ?? ""}${previous}`}
    </Notice>
  );
}

function Result({ result, latestReading, canWrite, mayWrite, onWrite }) {
  const isWrite = result.mode === "write";
  const newRows = result.new_rows ?? [];
  const divergences = result.divergences ?? [];
  const skipped = result.skipped ?? [];
  const blankRows = result.blank_rows ?? [];
  const staleReading = latestReading && result.reading_id !== latestReading.id;
  const writable = !isWrite && blankRows.length === 0 && !staleReading;

  return (
    <section className={styles.result} aria-labelledby="result-title">
      <header className={styles.resultHeader}>
        <h2 id="result-title" className={styles.resultTitle}>
          {`${isWrite ? "Gravação" : "Simulação"} de ${formatMoment(result.finished_at)}`}
        </h2>
        <p className={styles.resultNote}>
          {`Com a leitura de ${formatMoment(result.reading_finished_at)}`}
        </p>
      </header>

      <dl className={styles.figures}>
        <Figure label="Linhas na planilha" value={result.sheet_row_count} />
        <Figure label="Contratos elegíveis" value={result.eligible_count} />
        <Figure
          label={isWrite ? "Linhas gravadas" : "Linhas novas"}
          value={isWrite ? result.written_count : newRows.length}
        />
        <Figure label="Divergências" value={divergences.length} />
      </dl>

      {isWrite && result.verification && (
        <Notice tone={result.verification.ok ? "success" : "critical"}>
          {result.verification.message}
        </Notice>
      )}

      {blankRows.length > 0 && (
        <Notice tone="warning">
          {`A tabela tem linha em branco no meio (${describeRows(blankRows)}). O Terene só grava depois que elas forem apagadas ou preenchidas.`}
        </Notice>
      )}

      {!isWrite && staleReading && (
        <Notice tone="warning">
          {`Há uma leitura mais nova, de ${formatMoment(latestReading.finished_at)}. Simule de novo antes de gravar.`}
        </Notice>
      )}

      {writable && mayWrite && (
        <WriteControl
          count={newRows.length}
          disabled={!canWrite}
          onWrite={onWrite}
        />
      )}

      {writable && !mayWrite && (
        <p className={styles.resultNote}>
          Gravar na planilha é só para quem tem a permissão de gravação. Peça a
          um administrador do Terene.
        </p>
      )}

      <DataTable
        title={isWrite ? "Linhas gravadas" : "Linhas novas"}
        description={
          isWrite
            ? "Na ordem em que entraram no fim da tabela."
            : "Na ordem em que entram no fim da tabela: por vendedor, cliente e identificador."
        }
        empty="Nenhuma linha nova: todos os contratos elegíveis já estão na planilha."
        columns={[
          { label: "Vendedor" },
          { label: "Identificador", nowrap: true },
          { label: "Cliente" },
          { label: "Status no sistema" },
          { label: "Código", numeric: true },
        ]}
        rows={newRows.map((row) => ({
          key: row.code,
          cells: [
            row.seller,
            row.identifier,
            row.client,
            contractStatus.find(row.status).label,
            row.code,
          ],
        }))}
      />

      <DataTable
        title="Divergências"
        description="Linhas da planilha que não batem com a leitura. O Terene não mexe nelas: uma pessoa decide."
        empty="Nenhuma divergência."
        columns={[
          { label: "Linha", numeric: true },
          { label: "Identificador", nowrap: true },
          { label: "Divergência" },
          { label: "Na planilha" },
          { label: "No sistema" },
        ]}
        rows={divergences.map((item, index) => ({
          key: `${item.row}-${item.kind}-${index}`,
          cells: [
            item.row,
            item.identifier,
            item.description,
            item.sheet,
            item.source,
          ],
        }))}
      />

      {skipped.length > 0 && (
        <DataTable
          title="Fora da planilha"
          description="Contratos elegíveis que o Terene não acrescenta sozinho."
          columns={[
            { label: "Identificador", nowrap: true },
            { label: "Motivo" },
            { label: "Código", numeric: true },
          ]}
          rows={skipped.map((item) => ({
            key: item.code,
            cells: [item.identifier, item.reason, item.code],
          }))}
        />
      )}
    </section>
  );
}

function Figure({ label, value }) {
  return (
    <div className={styles.figure}>
      <dt>{label}</dt>
      <dd>
        {value === null || value === undefined ? "–" : formatInteger(value)}
      </dd>
    </div>
  );
}

// Writing asks twice: the spreadsheet is shared with the whole review team
function WriteControl({ count, disabled, onWrite }) {
  const [confirming, setConfirming] = useState(false);

  if (!confirming) {
    return (
      <div className={styles.writeBar}>
        <button
          type="button"
          className={layout.button}
          disabled={disabled}
          onClick={() => setConfirming(true)}
        >
          {count > 0
            ? `Gravar ${countOf(count, "linha", "linhas")} na planilha`
            : "Atualizar a aba Divergências"}
        </button>
      </div>
    );
  }

  return (
    <div
      className={styles.confirm}
      role="group"
      aria-label="Confirmar a gravação"
    >
      <p>
        {count > 0
          ? `${count === 1 ? "A linha entra" : `As ${formatInteger(count)} linhas entram`} no fim da tabela, na ordem abaixo, e a aba Divergências é reescrita. As linhas que já estão na planilha não mudam.`
          : "A aba Divergências é reescrita. As linhas que já estão na planilha não mudam."}
      </p>
      <div className={styles.confirmActions}>
        <button
          type="button"
          className={layout.button}
          disabled={disabled}
          onClick={() => {
            setConfirming(false);
            onWrite();
          }}
        >
          Confirmar e gravar
        </button>
        <button
          type="button"
          className={layout.secondaryButton}
          onClick={() => setConfirming(false)}
        >
          Cancelar
        </button>
      </div>
    </div>
  );
}

function DataTable({ title, description, empty, columns, rows }) {
  return (
    <section className={styles.section}>
      <h3 className={styles.sectionTitle}>
        {title}
        <span className={styles.count}>{formatInteger(rows.length)}</span>
      </h3>
      <p className={styles.sectionNote}>{description}</p>
      {rows.length === 0 ? (
        <p className={styles.sectionEmpty}>{empty}</p>
      ) : (
        <div className={styles.tableScroll}>
          <table className={styles.table}>
            <thead>
              <tr>
                {columns.map((column) => (
                  <th
                    key={column.label}
                    scope="col"
                    className={columnClass(column)}
                  >
                    {column.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.key}>
                  {row.cells.map((cell, index) => (
                    <td
                      key={columns[index].label}
                      className={columnClass(columns[index])}
                    >
                      {cell === "" || cell === null ? "–" : cell}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function columnClass(column) {
  return (
    [column.numeric && styles.numeric, column.nowrap && styles.nowrap]
      .filter(Boolean)
      .join(" ") || undefined
  );
}

function describeTarget(settings, latestReading) {
  const parts = [
    settings?.development ?? "Empreendimento não configurado",
    settings?.tab ? `aba ${settings.tab}` : null,
    latestReading
      ? `última leitura de ${formatMoment(latestReading.finished_at)}`
      : "nenhuma leitura concluída",
  ];

  return parts.filter(Boolean).join(" · ");
}

// The authorization comes from a script; the spreadsheet's address, from the person
function describeMissing(missing) {
  const google = missing.filter((name) => name.startsWith("GOOGLE_SHEETS_"));
  const spreadsheet = missing.filter(
    (name) => !name.startsWith("GOOGLE_SHEETS_"),
  );

  return [
    "O acesso à planilha não está configurado.",
    google.length > 0 &&
      "Falta autorizar o Google: rode npm run sheets:authorize.",
    spreadsheet.length > 0 &&
      `Falta apontar a planilha: preencha ${listNames(spreadsheet)} no .env.local (veja o README).`,
    "Depois, reinicie o npm run dev.",
  ]
    .filter(Boolean)
    .join(" ");
}

function describeRows(rows) {
  return rows.length === 1
    ? `linha ${rows[0]}`
    : `linhas ${rows.slice(0, -1).join(", ")} e ${rows.at(-1)}`;
}

function isRunning(candidate) {
  return candidate?.status === "queued" || candidate?.status === "running";
}
