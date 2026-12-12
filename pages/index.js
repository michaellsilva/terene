import Head from "next/head";
import { useRouter } from "next/router";
import Link from "next/link";
import { useEffect, useState } from "react";
import {
  formatInteger,
  formatMoment,
  formatShare,
} from "#components/format.js";
import AccountBar from "#components/account-bar.js";
import ChipRow from "#components/chip-row.js";
import ForbiddenPage from "#components/forbidden-page.js";
import NoCities from "#components/no-cities.js";
import { AlertIcon, Notice } from "#components/notice.js";
import controller from "#infra/controller.js";
import { ServiceError } from "#infra/errors.js";
import authorization from "#models/authorization.js";
import contract from "#models/contract.js";
import contractStatus from "#models/contract-status.js";
import reading from "#models/reading.js";
import styles from "../styles/home.module.css";
import layout from "../styles/layout.module.css";

const POLL_INTERVAL_MS = 1_000;
// A reading still queued after this long means the worker is probably off
const QUEUE_HINT_MS = 10_000;

// Only for a logged-in user with "read:reading"
export const getServerSideProps = controller.guardPage(
  "read:reading",
  loadProps,
  { summary: null, pendingSignatures: [] },
);

async function loadProps(context, user) {
  try {
    const summary = await reading.getSummary(user);
    const pendingSignatures = summary.latestDone
      ? await contract.countPendingSignatures(summary.latestDone.id, user)
      : [];
    return { props: { summary, pendingSignatures, databaseError: null } };
  } catch (error) {
    if (!(error instanceof ServiceError)) {
      throw error;
    }

    return {
      props: {
        summary: null,
        pendingSignatures: [],
        databaseError: { message: error.message, action: error.action },
      },
    };
  }
}

export default function Home({ user, forbidden, ...props }) {
  if (forbidden) {
    return <ForbiddenPage user={user} title="Conferência de contratos" />;
  }

  return <HomeContent user={user} {...props} />;
}

function HomeContent({ user, summary, pendingSignatures, databaseError }) {
  const router = useRouter();
  const [activeReading, setActiveReading] = useState(() =>
    isRunning(summary?.latest) ? summary.latest : null,
  );
  const [queueHint, setQueueHint] = useState(false);
  const [requesting, setRequesting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [requestError, setRequestError] = useState(null);

  // Follows the reading in progress and reloads the summary when it ends
  useEffect(() => {
    if (!activeReading) {
      return undefined;
    }

    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const response = await fetch(`/api/v1/readings/${activeReading.id}`);

        if (!response.ok) {
          throw new Error(`Reading returned ${response.status}`);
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
          setActiveReading(current);
          return;
        }

        // The button stays busy until the new numbers arrive, so it never shows next to the old ones
        setActiveReading(null);
        setQueueHint(false);
        setRefreshing(true);
        router
          .replace(router.asPath, undefined, { scroll: false })
          .finally(() => setRefreshing(false));
      } catch {
        // Tries again on the next tick
        if (!cancelled) {
          setActiveReading((previous) => previous && { ...previous });
        }
      }
    }, POLL_INTERVAL_MS);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [activeReading, router]);

  async function startReading() {
    setRequesting(true);
    setRequestError(null);

    try {
      const response = await fetch("/api/v1/readings", { method: "POST" });
      const body = await response.json();

      if (response.ok) {
        setActiveReading(body);
      } else {
        setRequestError(body);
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

  const latest = summary?.latest ?? null;
  const latestDone = summary?.latestDone ?? null;
  const allDevelopments = summary?.developments ?? [];
  const cities = summarizeCities(allDevelopments);
  // A city the summary does not have shows all of them
  const city = cities.some(({ name }) => name === single(router.query.cidade))
    ? single(router.query.cidade)
    : null;
  const developments = city
    ? allDevelopments.filter((development) => development.city === city)
    : allDevelopments;
  const busy = requesting || refreshing || activeReading !== null;
  // "Pode buscar": Ler agora reads the source system again
  const canRead = authorization.can(user, "create:reading");
  const seesNoCity = authorization.visibleCities(user)?.length === 0;

  return (
    <>
      <Head>
        <title>Terene · Conferência de contratos</title>
      </Head>
      <main className={layout.page}>
        <AccountBar user={user} />
        <header className={layout.header}>
          <div>
            <h1 className={layout.title}>Conferência de contratos</h1>
            {!seesNoCity && (
              <p className={layout.position}>
                {describePosition(latestDone, developments, city)}
              </p>
            )}
            {!seesNoCity && latestDone && (
              <nav className={styles.reports} aria-label="Relatórios">
                <Link href={reportHref("/relatorio", city)}>Relatório</Link>
                <Link href={reportHref("/pendencias", city)}>
                  Pendências por corretor
                </Link>
                <Link href={reportHref("/assinaturas", city)}>
                  Aprovados sem assinatura
                </Link>
                {authorization.can(user, "read:audit") && (
                  <Link href={reportHref("/auditoria", city)}>
                    Auditoria dos cadastros
                  </Link>
                )}
                {authorization.can(user, "read:audit") && (
                  <Link href={reportHref("/parecer", city)}>
                    Parecer do bot
                  </Link>
                )}
                {authorization.can(user, "read:audit") && (
                  <Link href="/bot">Bot de conferência</Link>
                )}
              </nav>
            )}
          </div>
          {canRead && (
            <button
              type="button"
              className={layout.button}
              onClick={startReading}
              disabled={busy}
            >
              {busy ? "Lendo…" : "Ler agora"}
            </button>
          )}
        </header>

        {databaseError && (
          <Notice tone="critical">
            {`${databaseError.message} ${databaseError.action}`}
          </Notice>
        )}

        {requestError && (
          <Notice tone="critical">
            {`Não deu para pedir a leitura. ${requestError.message} ${requestError.action}`}
          </Notice>
        )}

        {activeReading ? (
          <Progress reading={activeReading} queueHint={queueHint} />
        ) : (
          <LatestOutcome latest={latest} hasData={latestDone !== null} />
        )}

        {latestDone?.unknown_statuses?.length > 0 && (
          <Notice tone="warning">
            {`A última leitura trouxe status que o perfil não conhece (códigos ${latestDone.unknown_statuses.join(", ")}). Esses contratos aparecem como Status desconhecido até os códigos entrarem no perfil apontado por SOURCE_PROFILE.`}
          </Notice>
        )}

        {cities.length > 1 && (
          <div className={styles.filters}>
            <ChipRow
              label="Cidade"
              items={[
                {
                  key: "all",
                  label: "Todas",
                  count: sumTotals(cities),
                  href: "/",
                  current: city === null,
                },
                ...cities.map((candidate) => ({
                  key: candidate.name,
                  label: candidate.name,
                  count: candidate.total,
                  href: `/?${new URLSearchParams({ cidade: candidate.name })}`,
                  current: city === candidate.name,
                })),
              ]}
            />
          </div>
        )}

        {seesNoCity ? (
          !databaseError && <NoCities />
        ) : developments.length > 0 ? (
          <section className={styles.developments} aria-label="Empreendimentos">
            {developments.map((development) => (
              <DevelopmentCard
                key={JSON.stringify([development.city, development.name])}
                development={development}
                showCity={cities.length > 1}
                pendingSignatures={
                  pendingSignatures.find(
                    (pending) =>
                      pending.city === development.city &&
                      pending.development === development.name,
                  )?.count ?? 0
                }
              />
            ))}
          </section>
        ) : (
          !databaseError && (
            <div className={layout.empty}>
              <p>
                {latestDone
                  ? "A última leitura não trouxe contratos."
                  : canRead
                    ? "Nenhuma leitura ainda. Clique em Ler agora para fazer a primeira."
                    : "Nenhuma leitura ainda. A leitura roda toda madrugada."}
              </p>
            </div>
          )
        )}
      </main>
    </>
  );
}

function Progress({ reading, queueHint }) {
  if (reading.status === "running") {
    return <Notice tone="info">{describeProgress(reading)}</Notice>;
  }

  return (
    <Notice tone="info">
      {queueHint
        ? "A leitura ainda está na fila. O worker está ligado? O npm run dev liga o Next e o worker juntos."
        : "Leitura na fila."}
    </Notice>
  );
}

function LatestOutcome({ latest, hasData }) {
  const previousData = hasData
    ? " Os números abaixo são da última leitura completa."
    : "";

  if (latest?.status === "failed") {
    return (
      <Notice tone="critical">
        {`A leitura de ${formatMoment(latest.created_at)} falhou. ${latest.error?.message ?? ""} ${latest.error?.action ?? ""}${previousData}`}
      </Notice>
    );
  }

  if (latest?.status === "mismatched") {
    // The readings before the cities have none
    const city = latest.cities?.find(
      (candidate) => candidate.status === "mismatched",
    );
    const where = city?.name ? ` de ${city.name}` : "";

    return (
      <Notice tone="warning">
        {`A leitura de ${formatMoment(latest.created_at)} não fechou: entraram ou saíram contratos da lista${where} durante as ${city?.passes ?? latest.passes} passadas. Tente de novo em alguns minutos.${previousData}`}
      </Notice>
    );
  }

  return null;
}

function DevelopmentCard({ development, showCity, pendingSignatures }) {
  const [highlight, setHighlight] = useState(null);
  const counts = new Map(
    development.statuses.map(({ status, count }) => [status, count]),
  );
  // The main statuses always get a row, so the cards line up; the rare ones only when they happen
  const rows = contractStatus.list
    .filter(
      (status) => !status.outOfTotals && (status.main || counts.has(status.id)),
    )
    .map((status) => ({ ...status, count: counts.get(status.id) ?? 0 }));

  return (
    <article className={styles.card}>
      {showCity && development.city && (
        <p className={styles.cardCity}>{development.city}</p>
      )}
      <header className={styles.cardHeader}>
        <h2 className={styles.cardTitle}>{development.name}</h2>
        <p className={styles.cardTotal}>
          <strong>{formatInteger(development.total)}</strong>
          {development.total === 1 ? " contrato" : " contratos"}
        </p>
      </header>

      <StatusBar
        rows={rows.filter((row) => row.count > 0)}
        total={development.total}
        highlight={highlight}
        onHighlight={setHighlight}
      />

      <table className={styles.table}>
        <caption className={layout.visuallyHidden}>
          {`Contratos de ${development.name} por status`}
        </caption>
        <thead>
          <tr>
            <th scope="col">Status</th>
            <th scope="col" className={styles.numeric}>
              Contratos
            </th>
            <th scope="col" className={styles.numeric}>
              %
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr
              key={row.id}
              className={
                [
                  highlight?.status === row.id && styles.highlighted,
                  row.count === 0 && styles.zero,
                ]
                  .filter(Boolean)
                  .join(" ") || undefined
              }
              onMouseEnter={() =>
                setHighlight({ status: row.id, fromBar: false })
              }
              onMouseLeave={() => setHighlight(null)}
            >
              <th scope="row">
                <span
                  className={styles.swatch}
                  style={{ backgroundColor: row.color }}
                  aria-hidden="true"
                />
                <Link
                  href={contractsHref(development, row.id)}
                  className={styles.statusLink}
                >
                  {row.label}
                </Link>
                {row.id === "unknown" && (
                  <AlertIcon tone="critical" className={styles.rowIcon} />
                )}
              </th>
              <td className={styles.numeric}>{formatInteger(row.count)}</td>
              <td className={styles.numeric}>
                {formatShare(row.count, development.total)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      {pendingSignatures > 0 && (
        <p className={styles.signatureNote}>
          <AlertIcon tone="warning" className={styles.noteIcon} />
          <Link
            href={contractsHref(development, "approved", "pending")}
            className={styles.statusLink}
          >
            {pendingSignatures === 1
              ? "1 aprovado sem a assinatura do corretor ou do comprador"
              : `${formatInteger(pendingSignatures)} aprovados sem a assinatura do corretor ou do comprador`}
          </Link>
        </p>
      )}

      {development.cancelled > 0 && (
        <p className={styles.note}>
          {development.cancelled === 1
            ? "1 contrato cancelado fica fora do total."
            : `${formatInteger(development.cancelled)} contratos cancelados ficam fora do total.`}
        </p>
      )}
    </article>
  );
}

// The table under it carries every value, so the bar stays out of the accessibility tree
function StatusBar({ rows, total, highlight, onHighlight }) {
  if (total === 0) {
    return null;
  }

  // Where each segment's middle falls, as a share of the bar, to place its tooltip
  const segments = [];
  let start = 0;

  for (const row of rows) {
    const share = row.count / total;
    segments.push({ ...row, center: start + share / 2 });
    start += share;
  }
  const tooltip = highlight?.fromBar
    ? segments.find((segment) => segment.id === highlight.status)
    : null;

  return (
    <div className={styles.barArea} aria-hidden="true">
      <div className={styles.bar} onMouseLeave={() => onHighlight(null)}>
        {segments.map((segment) => (
          <div
            key={segment.id}
            className={
              highlight && highlight.status !== segment.id
                ? `${styles.segment} ${styles.dimmed}`
                : styles.segment
            }
            style={{ flexGrow: segment.count }}
            onMouseEnter={() =>
              onHighlight({ status: segment.id, fromBar: true })
            }
          >
            <span
              className={styles.segmentFill}
              style={{ backgroundColor: segment.color }}
            />
          </div>
        ))}
      </div>
      {tooltip && (
        <div
          className={styles.tooltip}
          style={{
            left: `clamp(96px, ${(tooltip.center * 100).toFixed(2)}%, calc(100% - 96px))`,
          }}
        >
          <strong>{formatInteger(tooltip.count)}</strong>
          <span>{`${tooltip.label} · ${formatShare(tooltip.count, total)}`}</span>
        </div>
      )}
    </div>
  );
}

// "Lendo a lista de contratos de Cidade Beta (cidade 2 de 3): passada 1." The city's name comes with
// its first pass.
function describeProgress(reading) {
  const cities = reading.cities ?? [];
  const index = cities.findIndex((city) => city.status === "reading");

  if (index === -1) {
    return "Lendo a lista de contratos.";
  }

  const city = cities[index];
  const where =
    cities.length > 1
      ? `${city.name ? ` de ${city.name}` : ""} (cidade ${index + 1} de ${cities.length})`
      : "";

  return `Lendo a lista de contratos${where}: passada ${city.passes + 1}.`;
}

function describePosition(latestDone, developments, city) {
  if (!latestDone) {
    return "Nenhuma leitura concluída ainda.";
  }

  const total = developments.reduce(
    (sum, development) => sum + development.total,
    0,
  );
  const moment = `Posição de ${formatMoment(latestDone.finished_at)}`;

  if (total === 0) {
    return `${moment} · nenhum contrato na lista`;
  }

  const contracts = `${formatInteger(total)} ${total === 1 ? "contrato" : "contratos"}`;
  const places = `${developments.length} ${developments.length === 1 ? "empreendimento" : "empreendimentos"}`;

  return `${moment} · ${contracts} em ${places}${city ? ` de ${city}` : ""}`;
}

// The cities of the summary, by name, with their totals
function summarizeCities(developments) {
  const cities = new Map();

  for (const development of developments.filter(({ city }) => city)) {
    const city = cities.get(development.city) ?? {
      name: development.city,
      total: 0,
    };
    city.total += development.total;
    cities.set(development.city, city);
  }

  return [...cities.values()].sort((first, second) =>
    first.name.localeCompare(second.name, "pt-BR"),
  );
}

function sumTotals(items) {
  return items.reduce((sum, item) => sum + item.total, 0);
}

function contractsHref(development, status, signature) {
  const query = new URLSearchParams({
    ...(development.city && { cidade: development.city }),
    empreendimento: development.name,
    status,
  });

  if (signature) {
    query.set("assinatura", signature);
  }

  return `/contratos?${query}`;
}

// The reports of the city chosen here, or of all of them
function reportHref(path, city) {
  return city ? `${path}?${new URLSearchParams({ cidade: city })}` : path;
}

function single(value) {
  return (Array.isArray(value) ? value[0] : value) || undefined;
}

function isRunning(candidate) {
  return candidate?.status === "queued" || candidate?.status === "running";
}
