import Head from "next/head";
import Link from "next/link";
import { useRouter } from "next/router";
import { useEffect, useState } from "react";
import AccountBar from "#components/account-bar.js";
import ChipRow from "#components/chip-row.js";
import ForbiddenPage from "#components/forbidden-page.js";
import {
  countOf,
  formatInteger,
  formatMoment,
  formatShare,
} from "#components/format.js";
import NoCities from "#components/no-cities.js";
import { Notice } from "#components/notice.js";
import { Cards, PlaceFilters } from "#components/report-parts.js";
import controller from "#infra/controller.js";
import { ServiceError, ValidationError } from "#infra/errors.js";
import auditRules from "#models/audit-rules.js";
import audit from "#models/audit.js";
import authorization from "#models/authorization.js";
import contractStatus from "#models/contract-status.js";
import contracts from "../styles/contracts.module.css";
import layout from "../styles/layout.module.css";
import styles from "../styles/report.module.css";

const POLL_INTERVAL_MS = 2_000;
// The run saves each contract as it goes, so the page fills in
const REFRESH_INTERVAL_MS = 10_000;
const QUEUE_HINT_MS = 15_000;

// What the audit found in the registration of each contract's client: a required field in blank, the
// second address, the reference contacts, a document not attached. The approved contracts first, where
// a finding means the review let something through, by finding and by attendant.
export const getServerSideProps = controller.guardPage(
  "read:audit",
  loadProps,
  { list: null },
);

async function loadProps({ query }, user) {
  try {
    const list = await audit.listLatest({
      user,
      city: single(query.cidade),
      development: single(query.empreendimento),
      scope: single(query.grupo),
      verdict: single(query.resultado),
    });
    return { props: { list, databaseError: null } };
  } catch (error) {
    // A filter that does not exist goes back to the page without filters
    if (error instanceof ValidationError) {
      return { redirect: { destination: "/auditoria", permanent: false } };
    }

    if (!(error instanceof ServiceError)) {
      throw error;
    }

    return {
      props: {
        list: null,
        databaseError: { message: error.message, action: error.action },
      },
    };
  }
}

export default function Audit({ user, forbidden, ...props }) {
  if (forbidden) {
    return <ForbiddenPage user={user} title="Auditoria dos cadastros" />;
  }

  return <AuditContent user={user} {...props} />;
}

function AuditContent({ user, list, databaseError }) {
  const router = useRouter();
  const [activeRun, setActiveRun] = useState(() =>
    isRunning(list?.latestRun) ? list.latestRun : null,
  );
  const [queueHint, setQueueHint] = useState(false);
  const [requesting, setRequesting] = useState(false);
  const [requestError, setRequestError] = useState(null);
  const running = activeRun !== null;
  const canRun = authorization.can(user, "create:audit_run");
  const seesNoCity = authorization.visibleCities(user)?.length === 0;

  // Follows the run in progress and reloads the page when it ends
  useEffect(() => {
    if (!activeRun) {
      return undefined;
    }

    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const response = await fetch(`/api/v1/audit-runs/${activeRun.id}`);

        if (!response.ok) {
          throw new Error(`Audit run returned ${response.status}`);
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
          setActiveRun(current);
          return;
        }

        setActiveRun(null);
        setQueueHint(false);
        router.replace(router.asPath, undefined, { scroll: false });
      } catch {
        // Tries again on the next tick
        if (!cancelled) {
          setActiveRun((previous) => previous && { ...previous });
        }
      }
    }, POLL_INTERVAL_MS);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [activeRun, router]);

  useEffect(() => {
    if (!running) {
      return undefined;
    }

    const timer = setInterval(() => {
      router.replace(router.asPath, undefined, { scroll: false });
    }, REFRESH_INTERVAL_MS);

    return () => clearInterval(timer);
  }, [running, router]);

  async function startRun() {
    setRequesting(true);
    setRequestError(null);

    try {
      // The run audits the group on the screen: the approved ones or the ones on their way
      const response = await fetch("/api/v1/audit-runs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope: list.scope }),
      });
      const body = await response.json();

      if (response.ok) {
        setActiveRun(body);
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

  const failed =
    !running && list?.latestRun?.status === "failed" ? list.latestRun : null;

  return (
    <>
      <Head>
        <title>Terene · Auditoria dos cadastros</title>
      </Head>
      <main className={`${layout.page} ${layout.wide}`}>
        <AccountBar user={user} />
        <header className={layout.header}>
          <div>
            <p className={layout.back}>
              <Link href="/">Conferência de contratos</Link>
            </p>
            <h1 className={layout.title}>Auditoria dos cadastros</h1>
            {list && !seesNoCity && (
              <p className={layout.position}>{describe(list)}</p>
            )}
          </div>
          {canRun && list?.latestReading && !seesNoCity && (
            <button
              type="button"
              className={layout.secondaryButton}
              onClick={startRun}
              disabled={requesting || running}
            >
              {running ? "Auditando…" : "Auditar cadastros"}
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
            {`Não deu para pedir a auditoria. ${requestError.message} ${requestError.action ?? ""}`.trim()}
          </Notice>
        )}

        {activeRun && <RunProgress run={activeRun} queueHint={queueHint} />}

        {failed && (
          <Notice tone="warning">
            {`A última auditoria parou antes do fim. ${failed.error?.message ?? ""} ${failed.error?.action ?? ""}`.trim()}
          </Notice>
        )}

        {list && seesNoCity && <NoCities />}

        {list && !seesNoCity && !list.latestReading && (
          <div className={layout.empty}>
            <p>
              Nenhuma leitura concluída ainda. A leitura roda toda madrugada.
            </p>
          </div>
        )}

        {list?.latestReading && !seesNoCity && (
          <>
            <Filters list={list} />
            <Cards cards={cardsOf(list)} />
            {list.finding_counts.length > 0 && <Findings list={list} />}
            {list.reviewers.some(({ findings }) => findings > 0) && (
              <Reviewers list={list} />
            )}
            {list.agreement.subjects.length > 0 && <Agreement list={list} />}
            <ContractTable list={list} />
          </>
        )}
      </main>
    </>
  );
}

function RunProgress({ run, queueHint }) {
  if (run.status === "queued") {
    return (
      <Notice tone="info">
        {queueHint
          ? "A auditoria ainda está na fila. O worker está ligado? O npm run dev liga o Next e o worker juntos."
          : "Auditoria na fila."}
      </Notice>
    );
  }

  if (run.target_count === null) {
    return <Notice tone="info">Escolhendo os contratos a auditar.</Notice>;
  }

  const done = run.audited_count + run.failed_count;

  return (
    <Notice tone="info">
      {`Lendo os cadastros: ${formatInteger(done)} de ${formatInteger(run.target_count)}${run.failed_count > 0 ? ` (${countOf(run.failed_count, "recusado", "recusados")} pelo sistema)` : ""}. A página se atualiza sozinha.`}
    </Notice>
  );
}

// City, development, group and verdict: each choice is a link, so a filtered page can be shared
function Filters({ list }) {
  return (
    <div className={styles.filters}>
      <PlaceFilters
        data={list}
        hrefFor={(place) =>
          hrefFor({ ...place, scope: list.scope, verdict: list.verdict })
        }
      />
      <ChipRow
        label="Grupo"
        items={auditRules.scopes.map((scope) => ({
          key: scope.id,
          label: scope.label,
          count: list.scope_counts[scope.id],
          href: hrefFor({
            city: list.city,
            development: list.development,
            scope: scope.id,
            verdict: list.verdict,
          }),
          current: list.scope === scope.id,
        }))}
      />
      <ChipRow
        label="Resultado"
        items={[
          ...auditRules.verdicts.map((verdict) => ({
            key: verdict.id,
            label: verdict.label,
            color: verdict.color,
          })),
          { key: auditRules.allVerdicts, label: "Todos" },
        ].map((verdict) => ({
          ...verdict,
          count: list.verdict_counts[verdict.key],
          href: hrefFor({
            city: list.city,
            development: list.development,
            scope: list.scope,
            verdict: verdict.key,
          }),
          current: list.verdict === verdict.key,
        }))}
      />
    </div>
  );
}

function cardsOf(list) {
  const counts = list.verdict_counts;
  const audited = counts.findings + counts.clear + counts.unknown;

  return auditRules.verdicts.map((verdict, index) => ({
    key: verdict.id,
    label: verdict.label,
    value: counts[verdict.id],
    note:
      verdict.id === "unaudited"
        ? `de ${countOf(counts[auditRules.allVerdicts], "contrato", "contratos")}`
        : `${formatShare(counts[verdict.id], audited)} dos ${formatInteger(audited)} auditados`,
    color: verdict.color,
    strong: index === 0,
  }));
}

function Findings({ list }) {
  return (
    <section className={styles.section} aria-labelledby="findings-title">
      <h2 id="findings-title" className={styles.sectionTitle}>
        O que falta
      </h2>
      <div className={styles.tableScroll}>
        <table className={styles.table}>
          <thead>
            <tr>
              <th scope="col">Achado</th>
              <th scope="col">Tipo</th>
              <th scope="col">Contratos</th>
            </tr>
          </thead>
          <tbody>
            {list.finding_counts.map((finding) => (
              <tr key={finding.key}>
                <td>{finding.label}</td>
                <td>
                  {
                    auditRules.groups.find(({ id }) => id === finding.group)
                      ?.label
                  }
                </td>
                <td className={styles.age}>{formatInteger(finding.count)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

// Only who reviewed a contract the audit already read: the others have no part to show yet
function Reviewers({ list }) {
  const reviewers = list.reviewers
    .map((reviewer) => ({
      ...reviewer,
      audited: reviewer.findings + reviewer.clear + reviewer.unknown,
    }))
    .filter(({ audited }) => audited > 0);

  return (
    <section className={styles.section} aria-labelledby="reviewers-title">
      <h2 id="reviewers-title" className={styles.sectionTitle}>
        Por atendente
      </h2>
      <div className={styles.tableScroll}>
        <table className={styles.table}>
          <thead>
            <tr>
              <th scope="col">Atendente</th>
              <th scope="col">Com achados</th>
              <th scope="col">Auditados</th>
              <th scope="col">Parte com achados</th>
            </tr>
          </thead>
          <tbody>
            {reviewers.map((reviewer) => (
              <tr key={reviewer.reviewer ?? "nobody"}>
                <td>{reviewer.reviewer ?? "Sem atendente"}</td>
                <td className={styles.age}>
                  {formatInteger(reviewer.findings)}
                </td>
                <td className={styles.age}>
                  {formatInteger(reviewer.audited)}
                </td>
                <td className={styles.age}>
                  {formatShare(reviewer.findings, reviewer.audited)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

// The audit next to what the reviewers ask for in the chat of the same contracts, subject by subject
function Agreement({ list }) {
  return (
    <section className={styles.section} aria-labelledby="agreement-title">
      <h2 id="agreement-title" className={styles.sectionTitle}>
        Auditoria e conferentes
      </h2>
      <div className={styles.tableScroll}>
        <table className={styles.table}>
          <thead>
            <tr>
              <th scope="col">Assunto</th>
              <th scope="col">Conferentes pedem</th>
              <th scope="col">Auditoria também aponta</th>
              <th scope="col">Só lendo o documento</th>
              <th scope="col">Só a auditoria aponta</th>
            </tr>
          </thead>
          <tbody>
            {list.agreement.subjects.map((subject) => (
              <tr key={subject.subject}>
                <td>{subject.label}</td>
                <td className={styles.age}>{formatInteger(subject.asked)}</td>
                <td className={styles.age}>{formatInteger(subject.matched)}</td>
                <td className={styles.age}>{formatInteger(subject.beyond)}</td>
                <td className={styles.age}>
                  {formatInteger(subject.audit_only)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function ContractTable({ list }) {
  const showCity = list.city === null && list.cities.length > 1;
  const showDevelopment = list.development === null;
  const showStatus = list.scope !== auditRules.defaultScope;
  const verdict =
    list.verdict === auditRules.allVerdicts
      ? null
      : auditRules.findVerdict(list.verdict);

  return (
    <section className={contracts.list} aria-labelledby="list-title">
      <div className={contracts.listHeader}>
        <h2 id="list-title" className={contracts.listTitle}>
          {verdict?.label ?? "Todos os contratos"}
          <span className={contracts.listCount}>
            {countOf(list.contracts.length, "contrato", "contratos")}
          </span>
        </h2>
      </div>

      {list.contracts.length === 0 ? (
        <p className={contracts.listEmpty}>Nenhum contrato neste filtro.</p>
      ) : (
        <div className={contracts.tableScroll}>
          <table className={contracts.table}>
            <thead>
              <tr>
                <th scope="col" className={contracts.unit}>
                  Código
                </th>
                {showCity && <th scope="col">Cidade</th>}
                {showDevelopment && <th scope="col">Empreendimento</th>}
                <th scope="col" className={contracts.unit}>
                  Identificador
                </th>
                <th scope="col">Corretor</th>
                <th scope="col">Atendente</th>
                {showStatus && <th scope="col">Status</th>}
                <th scope="col">Auditoria</th>
              </tr>
            </thead>
            <tbody>
              {list.contracts.map((item) => (
                <tr key={item.source_code}>
                  <td className={contracts.unit}>{item.source_code}</td>
                  {showCity && <td>{item.city ?? "–"}</td>}
                  {showDevelopment && <td>{item.development}</td>}
                  <td className={contracts.unit}>
                    {item.block !== null
                      ? `QD ${item.block} LT ${item.lot}`
                      : item.identifier}
                  </td>
                  <td>{item.broker ?? "–"}</td>
                  <td>{item.reviewer ?? "–"}</td>
                  {showStatus && (
                    <td>{contractStatus.find(item.status).label}</td>
                  )}
                  <td>
                    <AuditCell item={item} />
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

// What the audit found in one contract, in words; the time of the look is in the tooltip
function AuditCell({ item }) {
  const title = item.audited_at
    ? `Auditado em ${formatMoment(item.audited_at)}`
    : undefined;

  if (item.verdict === "unaudited") {
    return (
      <span className={contracts.muted}>
        {item.error ?? auditRules.findVerdict("unaudited").label}
      </span>
    );
  }

  if (item.findings.length === 0) {
    return (
      <span className={contracts.muted} title={title}>
        {item.verdict === "clear"
          ? auditRules.findVerdict("clear").label
          : (auditRules.unknownReasons[item.facts?.person] ??
            auditRules.findVerdict("unknown").label)}
      </span>
    );
  }

  return (
    <ul className={contracts.pendencies} title={title}>
      {item.findings.map((finding) => (
        <li key={auditRules.keyOf(finding)}>{auditRules.describe(finding)}</li>
      ))}
    </ul>
  );
}

// "Cidade Alfa · 120 de 816 aprovados com achados · auditados em 08/12 às 04h10"
function describe(list) {
  if (!list.latestReading) {
    return "Nenhuma leitura concluída ainda.";
  }

  const scope = auditRules.scopes.find(({ id }) => id === list.scope);

  return [
    list.development ?? list.city ?? "Todas as cidades",
    `${formatInteger(list.verdict_counts.findings)} de ${formatInteger(list.verdict_counts[auditRules.allVerdicts])} ${scope.label.toLowerCase()} com achados`,
    list.latestDoneRun
      ? `auditoria de ${formatMoment(list.latestDoneRun.finished_at)}`
      : "ainda sem auditoria concluída",
  ].join(" · ");
}

function hrefFor({
  city = null,
  development = null,
  scope = null,
  verdict = null,
}) {
  const query = new URLSearchParams(
    Object.entries({
      cidade: city,
      empreendimento: development,
      grupo: scope === auditRules.defaultScope ? null : scope,
      resultado: verdict === auditRules.defaultVerdict ? null : verdict,
    }).filter(([, value]) => value),
  ).toString();

  return query ? `/auditoria?${query}` : "/auditoria";
}

function isRunning(run) {
  return run?.status === "queued" || run?.status === "running";
}

function single(value) {
  return (Array.isArray(value) ? value[0] : value) || undefined;
}
