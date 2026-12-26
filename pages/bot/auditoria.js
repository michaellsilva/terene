import Head from "next/head";
import { useRouter } from "next/router";
import { useEffect, useState } from "react";
import BotHeader from "#components/bot-tabs.js";
import ChipRow from "#components/chip-row.js";
import ContractGroups from "#components/contract-groups.js";
import { Bar, Card } from "#components/dashboard-card.js";
import ForbiddenPage from "#components/forbidden-page.js";
import {
  countOf,
  formatInteger,
  formatMoment,
  formatShare,
} from "#components/format.js";
import NoCities from "#components/no-cities.js";
import { Notice } from "#components/notice.js";
import { Cards } from "#components/report-parts.js";
import PlacePickers from "#components/place-pickers.js";
import SearchBox, { HeaderTools } from "#components/search-box.js";
import TopBar from "#components/top-bar.js";
import controller from "#infra/controller.js";
import { ServiceError, ValidationError } from "#infra/errors.js";
import auditRules from "#models/audit-rules.js";
import audit from "#models/audit.js";
import authorization from "#models/authorization.js";
import botReview from "#models/bot-review.js";
import calendar from "#models/calendar.js";
import contractSearch from "#models/contract-search.js";
import board from "../../styles/bot-dashboard.module.css";
import lists from "../../styles/list.module.css";
import layout from "../../styles/layout.module.css";

const POLL_INTERVAL_MS = 2_000;
// The run saves each contract as it goes, so the page fills in
const REFRESH_INTERVAL_MS = 10_000;
const QUEUE_HINT_MS = 15_000;

// The "Auditoria dos aprovados" tab of the review bot's page (components/bot-tabs.js), the quality
// control of the review: what the audit found in the registration of the client of each approved
// contract (a required field in blank, the second address, the reference contacts, a document not
// attached), where a finding means the review let something through, by finding and by attendant. It
// opens on the contracts approved today, the ones its button audits: no run starts by itself. The
// findings of the contracts on their way are in the bot's opinion of each, in the "Parecer" tab.
export const getServerSideProps = controller.guardPage(
  "read:audit",
  loadProps,
  { list: null },
);

async function loadProps({ query }, user) {
  try {
    const place = {
      user,
      city: single(query.cidade),
      development: single(query.empreendimento),
    };
    const audits = audit.listLatest({
      ...place,
      scope: auditRules.defaultScope,
      verdict: single(query.resultado),
      period: single(query.periodo),
    });
    const [list, overview] = await Promise.all([
      audits,
      botReview.overview({ ...place, audits }),
    ]);
    return { props: { list, overview, databaseError: null } };
  } catch (error) {
    // A filter that does not exist goes back to the page without filters
    if (error instanceof ValidationError) {
      return {
        redirect: { destination: "/bot/auditoria", permanent: false },
      };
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
    return <ForbiddenPage user={user} title="Bot de conferência" />;
  }

  return <AuditContent user={user} {...props} />;
}

function AuditContent({ user, list, overview = null, databaseError }) {
  const router = useRouter();
  const [activeRun, setActiveRun] = useState(() =>
    isRunning(list?.latestRun) ? list.latestRun : null,
  );
  const [queueHint, setQueueHint] = useState(false);
  const [requesting, setRequesting] = useState(false);
  const [requestError, setRequestError] = useState(null);
  const [search, setSearch] = useState("");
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
      // The run audits the contracts approved today, of every city
      const response = await fetch("/api/v1/audit-runs", { method: "POST" });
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
        <title>Terene · Auditoria dos aprovados</title>
      </Head>
      <TopBar user={user} />
      <main className={`${layout.page} ${layout.wide}`}>
        <BotHeader
          current="audit"
          overview={list?.latestReading && !seesNoCity ? overview : null}
          positionAt={list?.latestReading?.position_at ?? null}
          place={list}
          pickers={
            list?.latestReading &&
            !seesNoCity && (
              <HeaderTools>
                <PlacePickers
                  data={list}
                  hrefFor={(place) =>
                    hrefFor({
                      ...place,
                      verdict: list.verdict,
                      period: list.period,
                    })
                  }
                />
                <SearchBox
                  value={search}
                  onChange={setSearch}
                  placeholder="Corretor, atendente, QD 12, código"
                />
              </HeaderTools>
            )
          }
          line={list?.latestReading && !seesNoCity ? describe(list) : null}
          action={
            canRun &&
            list?.latestReading &&
            !seesNoCity && (
              <button
                type="button"
                className={layout.secondaryButton}
                onClick={startRun}
                disabled={requesting || running}
              >
                {running ? "Auditando…" : "Auditar aprovados do dia"}
              </button>
            )
          }
        />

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

        {!running && !failed && leftToday(list) && (
          <Notice tone="warning">{describeLeft(list.latestDoneRun)}</Notice>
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
            <ChipRow label="Aprovados" items={periodsOf(list)} />
            <Cards label="Resultado" cards={cardsOf(list)} />
            {list.finding_counts.length > 0 && (
              <div className={board.halves}>
                <Findings list={list} />
                <Reviewers list={list} />
              </div>
            )}
            {list.agreement.subjects.length > 0 && <Agreement list={list} />}
            <ContractList list={list} search={search} />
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

// The contracts approved today, which the button audits, or every approved one with what was found then
function periodsOf(list) {
  return [
    { key: "today", label: "Hoje", count: list.today.total },
    { key: "all", label: "Todos", count: list.scope_counts.approved },
  ].map((item) => ({
    ...item,
    href: hrefFor({
      city: list.city,
      development: list.development,
      verdict: list.verdict,
      period: item.key,
    }),
    current: list.period === item.key,
  }));
}

// The verdicts, each card a link that filters the list, so a filtered page can be shared; the one chosen
// is the filled one
function cardsOf(list) {
  const counts = list.verdict_counts;
  const audited = counts.findings + counts.clear + counts.unknown;
  const all = counts[auditRules.allVerdicts];
  const scope = auditRules.scopes.find(({ id }) => id === list.scope);

  return [
    ...auditRules.verdicts.map((verdict) => ({
      key: verdict.id,
      label: verdict.label,
      value: counts[verdict.id],
      note:
        verdict.id === "unaudited"
          ? `de ${countOf(all, "contrato", "contratos")}`
          : `${formatShare(counts[verdict.id], audited)} dos ${formatInteger(audited)} auditados`,
      color: verdict.color,
    })),
    {
      key: auditRules.allVerdicts,
      label: "Todos",
      value: all,
      note: `${scope.label.toLowerCase()}${list.period === "today" ? " hoje" : ""}`,
    },
  ].map((card) => ({
    ...card,
    href: hrefFor({
      city: list.city,
      development: list.development,
      verdict: card.key,
      period: list.period,
    }),
    current: list.verdict === card.key,
  }));
}

// What the audit found, the most found first: a contract counts in each thing it lacks
function Findings({ list }) {
  const color = auditRules.findVerdict("findings").color;
  const max = list.finding_counts[0].count;

  return (
    <Card title="O que falta" detail="contratos">
      <ul className={board.items}>
        {list.finding_counts.map((finding) => (
          <li key={finding.key} className={board.lack}>
            <span>
              {finding.label}
              <span className={board.kind}>
                {
                  auditRules.groups.find(({ id }) => id === finding.group)
                    ?.label
                }
              </span>
            </span>
            <Bar count={finding.count} max={max} color={color} />
          </li>
        ))}
      </ul>
    </Card>
  );
}

// Only who reviewed a contract the audit already read: the others have no part to show yet
function Reviewers({ list }) {
  const color = auditRules.findVerdict("findings").color;
  const reviewers = list.reviewers
    .map((reviewer) => ({
      ...reviewer,
      audited: reviewer.findings + reviewer.clear + reviewer.unknown,
    }))
    .filter(({ audited }) => audited > 0);
  const max = Math.max(...reviewers.map(({ findings }) => findings));

  return (
    <Card title="Por atendente">
      <div className={board.scroll}>
        <table className={board.table}>
          <thead>
            <tr>
              <th scope="col">Atendente</th>
              <th scope="col">Com achados</th>
              <th scope="col" className={board.number}>
                Auditados
              </th>
              <th scope="col" className={board.number}>
                Parte com achados
              </th>
            </tr>
          </thead>
          <tbody>
            {reviewers.map((reviewer) => (
              <tr key={reviewer.reviewer ?? "nobody"}>
                <td>{reviewer.reviewer ?? "Sem atendente"}</td>
                <td className={board.barCell}>
                  <Bar count={reviewer.findings} max={max} color={color} />
                </td>
                <td className={board.number}>
                  {formatInteger(reviewer.audited)}
                </td>
                <td className={board.number}>
                  {formatShare(reviewer.findings, reviewer.audited)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

// The audit next to what the reviewers ask for in the chat of the same contracts, subject by subject
function Agreement({ list }) {
  return (
    <div className={board.whole}>
      <Card title="Auditoria e conferentes">
        <div className={board.scroll}>
          <table className={board.table}>
            <thead>
              <tr>
                <th scope="col">Assunto</th>
                <th scope="col" className={board.number}>
                  Conferentes pedem
                </th>
                <th scope="col" className={board.number}>
                  Auditoria também aponta
                </th>
                <th scope="col" className={board.number}>
                  Só lendo o documento
                </th>
                <th scope="col" className={board.number}>
                  Só a auditoria aponta
                </th>
              </tr>
            </thead>
            <tbody>
              {list.agreement.subjects.map((subject) => (
                <tr key={subject.subject}>
                  <td>{subject.label}</td>
                  <td className={board.number}>
                    {formatInteger(subject.asked)}
                  </td>
                  <td className={board.number}>
                    {formatInteger(subject.matched)}
                  </td>
                  <td className={board.number}>
                    {formatInteger(subject.beyond)}
                  </td>
                  <td className={board.number}>
                    {formatInteger(subject.audit_only)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}

// The contracts by development; the search finds a word in any column
function ContractList({ list, search }) {
  const searching = contractSearch.isActive(search);
  const shown = contractSearch.filter(list.contracts, search);
  const verdict =
    list.verdict === auditRules.allVerdicts
      ? null
      : auditRules.findVerdict(list.verdict);

  return (
    <section className={lists.list} aria-labelledby="list-title">
      <div className={lists.toolbar}>
        <h2 id="list-title" className={lists.title}>
          {verdict?.label ?? "Todos os contratos"}
          <span className={lists.count}>
            {searching
              ? `${formatInteger(shown.length)} de ${countOf(list.contracts.length, "contrato", "contratos")}`
              : countOf(list.contracts.length, "contrato", "contratos")}
          </span>
        </h2>
      </div>

      {shown.length === 0 ? (
        <p className={lists.listEmpty}>
          {searching
            ? "Nenhum contrato da lista tem o que foi buscado."
            : list.period === "today" && list.today.total === 0
              ? "Nenhum contrato aprovado hoje. Em Contratos, o botão Atualizar fila traz as aprovações mais novas."
              : "Nenhum contrato neste filtro."}
        </p>
      ) : (
        <ContractGroups
          contracts={shown}
          all={list.contracts}
          searching={searching}
          showCity={list.city === null && list.cities.length > 1}
          showStatus={false}
          detail={{
            label: "Auditoria",
            render: (item) => <AuditCell item={item} />,
          }}
        />
      )}
    </section>
  );
}

// What the audit found in one contract, in words, and when it read the registration
function AuditCell({ item }) {
  if (item.verdict === "unaudited") {
    return (
      <span className={lists.muted}>
        {item.error ?? auditRules.findVerdict("unaudited").label}
      </span>
    );
  }

  return (
    <div>
      {item.findings.length > 0 ? (
        <ul className={lists.pendencies}>
          {item.findings.map((finding) => (
            <li key={auditRules.keyOf(finding)}>
              {auditRules.describe(finding)}
            </li>
          ))}
        </ul>
      ) : (
        <span className={lists.muted}>
          {item.verdict === "clear"
            ? auditRules.findVerdict("clear").label
            : (auditRules.unknownReasons[item.facts?.person] ??
              auditRules.findVerdict("unknown").label)}
        </span>
      )}
      {auditRules.notesOf(item.facts).map((note) => (
        <div key={note} className={lists.muted}>
          {note}
        </div>
      ))}
      <div className={lists.muted}>
        {`Cadastro lido em ${formatMoment(item.audited_at)}${isFromBefore(item) ? ", antes da aprovação" : ""}`}
      </div>
    </div>
  );
}

// Where the time of the approval is known, the registration read before it: the broker may have changed
// it since
function isFromBefore(item) {
  return item.approved_at !== null && !auditRules.readSinceApproval(item);
}

// "Cidade Alfa · 9 de 12 aprovados hoje já auditados · auditoria de 08/12 às 04h10"; of all the approved
// ones, "120 de 816 aprovados com achados"
function describe(list) {
  if (!list.latestReading) {
    return "Nenhuma leitura concluída ainda.";
  }

  const { today } = list;

  return [
    list.development ?? list.city ?? "Todas as cidades",
    list.period === "today"
      ? `${formatInteger(today.audited)} de ${formatInteger(today.total)} aprovados hoje já auditados`
      : `${formatInteger(list.verdict_counts.findings)} de ${formatInteger(list.verdict_counts[auditRules.allVerdicts])} aprovados com achados`,
    list.latestDoneRun
      ? `auditoria de ${formatMoment(list.latestDoneRun.finished_at)}`
      : "ainda sem auditoria concluída",
  ].join(" · ");
}

// Whether the last run was asked for today and left contracts of the day
function leftToday(list) {
  const run = list?.latestDoneRun;

  return (
    run?.waiting_count > 0 && calendar.dayOf(run.created_at) === list.today.day
  );
}

// What the last run left, at its limit of contracts or at the day's limit of requests
function describeLeft(run) {
  return `A última auditoria leu ${formatInteger(run.audited_count)} e deixou ${countOf(run.waiting_count, "contrato", "contratos")} para depois, pelo limite de consultas ao sistema de origem. O botão continua de onde ela parou, com os aprovados do dia.`;
}

function hrefFor({
  city = null,
  development = null,
  verdict = null,
  period = null,
}) {
  const query = new URLSearchParams(
    Object.entries({
      cidade: city,
      empreendimento: development,
      periodo: period === "today" ? null : period,
      resultado: verdict === auditRules.defaultVerdict ? null : verdict,
    }).filter(([, value]) => value),
  ).toString();

  return query ? `/bot/auditoria?${query}` : "/bot/auditoria";
}

function isRunning(run) {
  return run?.status === "queued" || run?.status === "running";
}

function single(value) {
  return (Array.isArray(value) ? value[0] : value) || undefined;
}
