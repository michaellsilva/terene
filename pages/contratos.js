import Head from "next/head";
import Link from "next/link";
import { useRouter } from "next/router";
import { useEffect, useRef, useState } from "react";
import { countOf, formatInteger, formatMoment } from "#components/format.js";
import AccountBar from "#components/account-bar.js";
import ChipRow from "#components/chip-row.js";
import ForbiddenPage from "#components/forbidden-page.js";
import NoCities from "#components/no-cities.js";
import { AlertIcon, Notice } from "#components/notice.js";
import PendencyCell from "#components/pendency-cell.js";
import controller from "#infra/controller.js";
import { ServiceError, ValidationError } from "#infra/errors.js";
import authorization from "#models/authorization.js";
import contract from "#models/contract.js";
import contractActionRules from "#models/contract-action-rules.js";
import contractSearch from "#models/contract-search.js";
import contractStatus from "#models/contract-status.js";
import signatureStatus from "#models/signature-status.js";
import styles from "../styles/contracts.module.css";
import layout from "../styles/layout.module.css";

const POLL_INTERVAL_MS = 2_000;
// While a sweep or the reading of the chats runs, the list reloads this often to show what is done
const REFRESH_INTERVAL_MS = 15_000;
// A sweep still queued after this long means the worker is probably off
const QUEUE_HINT_MS = 10_000;
// The refresh of one contract takes a few seconds; past this long it is given up on the screen
const CONTRACT_REFRESH_POLL_MS = 1_000;
const CONTRACT_REFRESH_LIMIT_MS = 60_000;
// An approval may wait 10 minutes for the signatures; past this long the screen stops following it
const CONTRACT_ACTION_LIMIT_MS = 15 * 60_000;
// The address takes the search this long after the typing stops
const SEARCH_DELAY_MS = 400;

// Only for a logged-in user with "read:contract"
export const getServerSideProps = controller.guardPage(
  "read:contract",
  loadProps,
  { list: null },
);

async function loadProps({ query }, user) {
  try {
    const list = await contract.listLatest({
      user,
      city: single(query.cidade),
      development: single(query.empreendimento),
      status: single(query.status),
      signature: single(query.assinatura),
    });
    return { props: { list, databaseError: null } };
  } catch (error) {
    // A status or filter typed by hand that does not exist falls back to the defaults
    if (error instanceof ValidationError) {
      return {
        redirect: {
          destination: hrefFor({
            city: single(query.cidade) ?? null,
            development: single(query.empreendimento) ?? null,
            search: single(query.busca) ?? null,
          }),
          permanent: false,
        },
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

export default function Contracts({ user, forbidden, ...props }) {
  if (forbidden) {
    return <ForbiddenPage user={user} title="Contratos" />;
  }

  return <ContractsContent user={user} {...props} />;
}

function ContractsContent({ user, list, databaseError }) {
  const router = useRouter();
  const [activeSweep, setActiveSweep] = useState(() =>
    isRunning(list?.latestSweep) ? list.latestSweep : null,
  );
  const [queueHint, setQueueHint] = useState(false);
  const [requesting, setRequesting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [requestError, setRequestError] = useState(null);
  const sweepRunning = activeSweep !== null;
  const status = contractStatus.find(list?.status ?? "approved");
  const chatRunning =
    status.withChat === true && isReadingChats(list?.latestReading);
  // Contracts being refreshed by the button on their row, by code
  const [refreshingContracts, setRefreshingContracts] = useState(
    () => new Set(),
  );
  const [refreshNotices, setRefreshNotices] = useState([]);
  // Refreshed by a click on this page, so their check mark comes in with a little animation
  const [justRefreshed, setJustRefreshed] = useState(() => new Set());
  const mounted = useRef(true);
  // The search box of the list, kept in the address (?busca=) a moment after the typing stops
  const [search, setSearch] = useState(() => single(router.query.busca) ?? "");
  // "Pode buscar": the buttons that read the source system again
  const canRefresh = authorization.can(user, "create:contract_refresh");
  const canSweep = authorization.can(user, "create:signature_sweep");
  // Changing contracts in the source system, given one account at a time (models/contract-action.js)
  const canAct = authorization.can(user, "create:contract_action");
  // Contracts with an action on its way, by code: what the row says meanwhile
  const [actingContracts, setActingContracts] = useState(() => new Map());
  // The action waiting for the person to confirm it: { item, action }
  const [confirming, setConfirming] = useState(null);
  const seesNoCity = authorization.visibleCities(user)?.length === 0;

  // The address follows the search box without loading the list again, so a reload or a shared link
  // keeps it
  useEffect(() => {
    const wanted = search.trim();

    if ((single(router.query.busca) ?? "") === wanted) {
      return undefined;
    }

    const timer = setTimeout(() => {
      const query = { ...router.query, busca: wanted };

      if (!wanted) {
        delete query.busca;
      }

      router.replace({ pathname: router.pathname, query }, undefined, {
        shallow: true,
        scroll: false,
      });
    }, SEARCH_DELAY_MS);

    return () => clearTimeout(timer);
  }, [search, router]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // Follows the sweep in progress and reloads the list when it ends
  useEffect(() => {
    if (!activeSweep) {
      return undefined;
    }

    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const response = await fetch(
          `/api/v1/signature-sweeps/${activeSweep.id}`,
        );

        if (!response.ok) {
          throw new Error(`Signature sweep returned ${response.status}`);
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
          setActiveSweep(current);
          return;
        }

        setActiveSweep(null);
        setQueueHint(false);
        setRefreshing(true);
        router
          .replace(router.asPath, undefined, { scroll: false })
          .finally(() => setRefreshing(false));
      } catch {
        // Tries again on the next tick
        if (!cancelled) {
          setActiveSweep((previous) => previous && { ...previous });
        }
      }
    }, POLL_INTERVAL_MS);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [activeSweep, router]);

  // The sweep and the reading of the chats save each contract as they go, so the list fills in
  useEffect(() => {
    if (!sweepRunning && !chatRunning) {
      return undefined;
    }

    const timer = setInterval(() => {
      router.replace(router.asPath, undefined, { scroll: false });
    }, REFRESH_INTERVAL_MS);

    return () => clearInterval(timer);
  }, [sweepRunning, chatRunning, router]);

  // Reads one contract again (status, pendência, signature) and reloads the list when it is done
  async function refreshContract(item) {
    const unit = describeUnit(item);
    const markRefreshing = (on) =>
      setRefreshingContracts((previous) => {
        const next = new Set(previous);

        if (on) {
          next.add(item.source_code);
        } else {
          next.delete(item.source_code);
        }

        return next;
      });
    const notify = (notice) =>
      setRefreshNotices((previous) => [
        ...previous.filter((other) => other.code !== item.source_code),
        { code: item.source_code, ...notice },
      ]);

    markRefreshing(true);

    try {
      const response = await fetch("/api/v1/contract-refreshes", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ source_code: item.source_code }),
      });
      let current = await response.json();

      if (!response.ok) {
        throw current;
      }

      const giveUpAt = Date.now() + CONTRACT_REFRESH_LIMIT_MS;

      while (isRunning(current)) {
        if (!mounted.current) {
          return;
        }

        if (Date.now() > giveUpAt) {
          throw {
            message: "A atualização está demorando mais que o normal.",
            action:
              "O worker está ligado? O npm run dev liga o Next e o worker juntos.",
          };
        }

        await new Promise((resolve) =>
          setTimeout(resolve, CONTRACT_REFRESH_POLL_MS),
        );
        const polled = await fetch(`/api/v1/contract-refreshes/${current.id}`);
        current = await polled.json();

        if (!polled.ok) {
          throw current;
        }
      }

      // A failed refresh may still have saved part of it, like the status
      await router.replace(router.asPath, undefined, { scroll: false });

      if (current.status === "failed") {
        throw current.error;
      }

      setJustRefreshed((previous) => new Set(previous).add(item.source_code));

      if (current.status_before !== current.status_after) {
        notify({
          tone: "success",
          text: `${unit} passou de ${contractStatus.find(current.status_before).label} para ${contractStatus.find(current.status_after).label}.`,
        });
      }
    } catch (error) {
      notify({
        tone: "warning",
        text: `${unit}: ${error?.message ?? "o servidor do Terene não respondeu."} ${error?.action ?? ""}`.trim(),
      });
    } finally {
      if (mounted.current) {
        markRefreshing(false);
      }
    }
  }

  // Asks the worker to change the contract in the source system and follows it to the end
  async function runAction(item, action) {
    const unit = describeUnit(item);
    const notify = (notice) =>
      setRefreshNotices((previous) => [
        ...previous.filter((other) => other.code !== item.source_code),
        { code: item.source_code, ...notice },
      ]);
    const mark = (label) =>
      setActingContracts((previous) => {
        const next = new Map(previous);

        if (label) {
          next.set(item.source_code, label);
        } else {
          next.delete(item.source_code);
        }

        return next;
      });

    setConfirming(null);
    mark(action.running);

    try {
      const response = await fetch("/api/v1/contract-actions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          source_code: item.source_code,
          action: action.id,
          status_seen: status.id,
        }),
      });
      let current = await response.json();

      if (!response.ok) {
        throw current;
      }

      const giveUpAt = Date.now() + CONTRACT_ACTION_LIMIT_MS;

      while (["queued", "running", "waiting"].includes(current.status)) {
        if (!mounted.current) {
          return;
        }

        if (Date.now() > giveUpAt) {
          throw {
            message: "A ação está demorando mais que o normal.",
            action:
              "Daqui a pouco, confira o contrato com o botão Atualizar. O worker está ligado?",
          };
        }

        mark(
          current.status === "waiting"
            ? "Esperando as assinaturas…"
            : action.running,
        );
        await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
        const polled = await fetch(`/api/v1/contract-actions/${current.id}`);
        current = await polled.json();

        if (!polled.ok) {
          throw current;
        }
      }

      await router.replace(router.asPath, undefined, { scroll: false });
      notify(describeOutcome(unit, current));
    } catch (error) {
      notify({
        tone: "warning",
        text: `${unit}: ${error?.message ?? "o servidor do Terene não respondeu."} ${error?.action ?? ""}`.trim(),
      });
    } finally {
      if (mounted.current) {
        mark(null);
      }
    }
  }

  async function startSweep() {
    setRequesting(true);
    setRequestError(null);

    try {
      const response = await fetch("/api/v1/signature-sweeps", {
        method: "POST",
      });
      const body = await response.json();

      if (response.ok) {
        setActiveSweep(body);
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

  return (
    <>
      <Head>
        <title>{`Terene · ${status.label}`}</title>
      </Head>
      <main className={`${layout.page} ${layout.wide}`}>
        <AccountBar user={user} />
        <header className={layout.header}>
          <div>
            <p className={layout.back}>
              <Link href="/">Conferência de contratos</Link>
            </p>
            <h1 className={layout.title}>
              {list?.development ?? list?.city ?? "Todos os empreendimentos"}
            </h1>
            <p className={layout.position}>{describePosition(list)}</p>
          </div>
        </header>

        {databaseError && (
          <Notice tone="critical">
            {`${databaseError.message} ${databaseError.action}`}
          </Notice>
        )}

        {list && seesNoCity && <NoCities />}

        {list && !seesNoCity && !list.latestReading && (
          <div className={layout.empty}>
            <p>
              {authorization.can(user, "create:reading")
                ? "Nenhuma leitura concluída ainda. Clique em Ler agora na conferência de contratos."
                : "Nenhuma leitura concluída ainda. A leitura roda toda madrugada."}
            </p>
          </div>
        )}

        {list?.latestReading && !seesNoCity && (
          <>
            <Filters list={list} search={search} />

            {list.signature && (
              <Signatures
                list={list}
                search={search}
                activeSweep={activeSweep}
                queueHint={queueHint}
                busy={requesting || refreshing || sweepRunning}
                requestError={requestError}
                onSweep={canSweep ? startSweep : null}
              />
            )}

            {status.withChat && <ChatProgress reading={list.latestReading} />}

            {refreshNotices.map((notice) => (
              <Notice key={notice.code} tone={notice.tone}>
                {notice.text}
              </Notice>
            ))}

            <ContractTable
              list={list}
              showReviewer={authorization.canSeeReviewers(user)}
              search={search}
              onSearch={setSearch}
              status={status}
              refreshing={refreshingContracts}
              justRefreshed={justRefreshed}
              onRefresh={canRefresh ? refreshContract : null}
              acting={actingContracts}
              onAction={
                canAct
                  ? (item, action) => setConfirming({ item, action })
                  : null
              }
            />
          </>
        )}

        {confirming && (
          <ConfirmAction
            item={confirming.item}
            action={confirming.action}
            onConfirm={() => runAction(confirming.item, confirming.action)}
            onCancel={() => setConfirming(null)}
          />
        )}
      </main>
    </>
  );
}

// City, development and status: each choice is a link, so a filtered list can be shared and reloaded.
// Choosing a city shows only its developments. The search of the list goes along.
function Filters({ list, search }) {
  const counts = list.status_counts;
  const statuses = contractStatus.list.filter(
    (status) => !status.outOfTotals && (status.main || counts[status.id] > 0),
  );
  const sum = (items) => items.reduce((total, item) => total + item.total, 0);

  return (
    <div className={styles.filters}>
      {list.cities.length > 1 && (
        <ChipRow
          label="Cidade"
          items={[
            {
              key: "all",
              label: "Todas",
              count: sum(list.cities),
              href: hrefFor({ search, status: list.status }),
              current: list.city === null,
            },
            ...list.cities.map((city) => ({
              key: city.name,
              label: city.name,
              count: city.total,
              href: hrefFor({ search, city: city.name, status: list.status }),
              current: list.city === city.name,
            })),
          ]}
        />
      )}
      {list.developments.length > 1 && (
        <ChipRow
          label="Empreendimento"
          items={[
            {
              key: "all",
              label: "Todos",
              count: sum(list.developments),
              href: hrefFor({ search, city: list.city, status: list.status }),
              current: list.development === null,
            },
            ...list.developments.map((development) => ({
              key: development.name,
              label: development.name,
              count: development.total,
              href: hrefFor({
                search,
                city: list.city,
                development: development.name,
                status: list.status,
              }),
              current: list.development === development.name,
            })),
          ]}
        />
      )}
      <ChipRow
        label="Status"
        items={statuses.map((status) => ({
          key: status.id,
          label: status.label,
          count: counts[status.id] ?? 0,
          color: status.color,
          href: hrefFor({
            search,
            city: list.city,
            development: list.development,
            status: status.id,
          }),
          current: list.status === status.id,
        }))}
      />
    </div>
  );
}

// Approved contracts: where their signatures stand, and the button that looks again, for whoever may
// search (onSweep)
function Signatures({
  list,
  search,
  activeSweep,
  queueHint,
  busy,
  requestError,
  onSweep,
}) {
  const counts = list.signature_counts;
  const latestSweep = list.latestSweep;
  const done = list.latestDoneSweep;
  // No sweep ever finished. A list of contracts none of which was checked is not enough: a new contract
  // or a search can show one even after many sweeps.
  const neverChecked = !done && counts.all > 0;

  return (
    <section className={styles.signatures} aria-labelledby="signatures-title">
      <div className={styles.signaturesHeader}>
        <div>
          <h2 id="signatures-title" className={styles.signaturesTitle}>
            Assinaturas
          </h2>
          <p className={styles.signaturesNote}>
            {done
              ? `Verificadas em ${formatMoment(done.finished_at)}, com a leitura de ${formatMoment(done.reading_finished_at)}`
              : "Ainda não verificadas"}
          </p>
        </div>
        {onSweep && (
          <button
            type="button"
            className={layout.secondaryButton}
            onClick={onSweep}
            disabled={busy}
          >
            {activeSweep ? "Verificando…" : "Verificar assinaturas"}
          </button>
        )}
      </div>

      {requestError && (
        <Notice tone="critical">
          {`Não deu para pedir a verificação. ${requestError.message} ${requestError.action}`}
        </Notice>
      )}

      {activeSweep ? (
        <SweepProgress sweep={activeSweep} queueHint={queueHint} />
      ) : (
        latestSweep?.status === "failed" && (
          <Notice tone="critical">
            {`A verificação de ${formatMoment(latestSweep.created_at)} parou. ${latestSweep.error?.message ?? ""} ${latestSweep.error?.action ?? ""}`}
          </Notice>
        )
      )}

      {!activeSweep && neverChecked && (
        <Notice tone="warning">
          {onSweep
            ? "Clique em Verificar assinaturas. A primeira verificação leva uns 20 minutos, e a lista vai se preenchendo enquanto isso."
            : "As assinaturas ainda não foram verificadas. A verificação roda toda madrugada, depois da leitura."}
        </Notice>
      )}

      {done?.unknown_signers > 0 && (
        <Notice tone="warning">
          {`${countOf(done.unknown_signers, "signatário veio", "signatários vieram")} com grupo ou status que o perfil não conhece. Eles contam como assinatura pendente até o perfil apontado por SOURCE_PROFILE ser atualizado.`}
        </Notice>
      )}

      <ChipRow
        label="Assinatura"
        items={signatureStatus.filters.map((filter) => ({
          key: filter.id,
          label: filter.label,
          count: counts[filter.id] ?? 0,
          href: hrefFor({
            search,
            city: list.city,
            development: list.development,
            status: list.status,
            signature: filter.id,
          }),
          current: list.signature === filter.id,
        }))}
      />
    </section>
  );
}

function SweepProgress({ sweep, queueHint }) {
  if (sweep.status === "queued") {
    return (
      <Notice tone="info">
        {queueHint
          ? "A verificação ainda está na fila. O worker está ligado? O npm run dev liga o Next e o worker juntos."
          : "Verificação na fila."}
      </Notice>
    );
  }

  if (sweep.target_count === null) {
    return <Notice tone="info">Lendo a lista de pedidos de assinatura.</Notice>;
  }

  const done = sweep.checked_count + sweep.failed_count;

  return (
    <Notice tone="info">
      {`Lendo quem já assinou: ${formatInteger(done)} de ${countOf(sweep.target_count, "pedido", "pedidos")}${sweep.failed_count > 0 ? ` (${countOf(sweep.failed_count, "recusado", "recusados")} pelo sistema)` : ""}. A lista abaixo se atualiza sozinha.`}
    </Notice>
  );
}

// The chats of the contracts with a pendência are read right after each reading
function ChatProgress({ reading }) {
  if (reading.chat_total === null) {
    return null;
  }

  if (reading.chat_finished_at === null) {
    const done = reading.chat_read + reading.chat_failed;

    return (
      <Notice tone="info">
        {`Lendo o chat dos contratos com pendência: ${formatInteger(done)} de ${formatInteger(reading.chat_total)}. A lista abaixo se atualiza sozinha.`}
      </Notice>
    );
  }

  if (reading.chat_error) {
    return (
      <Notice tone="warning">
        {`${reading.chat_error.message} ${reading.chat_error.action}`}
      </Notice>
    );
  }

  if (reading.chat_failed > 0) {
    return (
      <Notice tone="warning">
        {`O sistema de origem recusou ${countOf(reading.chat_failed, "chat", "chats")} na última leitura. Nesses contratos vale o que foi visto antes.`}
      </Notice>
    );
  }

  return null;
}

// The refresh button of each row is there for whoever may search (onRefresh), and the buttons that
// change the contract in the source system for whoever may (onAction), in the statuses that have them.
// The search box finds a word in any column (models/contract-search.js).
function ContractTable({
  list,
  showReviewer,
  search,
  onSearch,
  status,
  refreshing,
  justRefreshed,
  onRefresh,
  acting,
  onAction,
}) {
  const searching = contractSearch.isActive(search);
  const contracts = contractSearch.filter(list.contracts, search);
  const showCity = list.city === null && list.cities.length > 1;
  const showDevelopment = list.development === null;
  const showPendency = status.withChat === true;
  const showSignature = list.signature !== null;
  const filter = showSignature
    ? signatureStatus.findFilter(list.signature)
    : null;
  const title = filter && filter.id !== "all" ? filter.label : status.label;
  const showActions =
    onAction !== null &&
    contractActionRules.actions.some((action) =>
      action.statuses.includes(status.id),
    );

  return (
    <section className={styles.list} aria-labelledby="list-title">
      <div className={styles.listHeader}>
        <h2 id="list-title" className={styles.listTitle}>
          {title}
          <span className={styles.listCount}>
            {searching
              ? `${formatInteger(contracts.length)} de ${countOf(list.contracts.length, "contrato", "contratos")}`
              : countOf(contracts.length, "contrato", "contratos")}
          </span>
        </h2>
        <input
          type="search"
          className={styles.search}
          value={search}
          onChange={(event) => onSearch(event.target.value)}
          placeholder={
            showReviewer
              ? "Buscar: corretor, atendente, QD 12, código…"
              : "Buscar: corretor, QD 12, código…"
          }
          aria-label="Buscar na lista"
          autoComplete="off"
          spellCheck={false}
        />
      </div>

      {contracts.length === 0 ? (
        <p className={styles.listEmpty}>
          {searching
            ? "Nenhum contrato da lista tem o que foi buscado."
            : "Nenhum contrato neste filtro."}
        </p>
      ) : (
        <div className={styles.tableScroll}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th scope="col" className={styles.unit}>
                  Código
                </th>
                {showCity && <th scope="col">Cidade</th>}
                {showDevelopment && <th scope="col">Empreendimento</th>}
                <th scope="col" className={styles.unit}>
                  Identificador
                </th>
                <th scope="col">Corretor</th>
                {showReviewer && <th scope="col">Atendente</th>}
                {showPendency && (
                  <th scope="col" className={styles.pendencyColumn}>
                    Pendência
                  </th>
                )}
                {showSignature && <th scope="col">Assinatura</th>}
                {showActions && <th scope="col">No sistema de origem</th>}
                {onRefresh && (
                  <th scope="col">
                    <span className={styles.visuallyHidden}>Atualizar</span>
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {contracts.map((item) => (
                <tr key={item.source_code}>
                  {/* The contract's code in the source system, to search for it there */}
                  <td className={styles.unit}>{item.source_code}</td>
                  {showCity && <td>{item.city ?? "–"}</td>}
                  {showDevelopment && <td>{item.development}</td>}
                  <td className={styles.unit}>{describeUnit(item)}</td>
                  <td>{item.broker ?? "–"}</td>
                  {showReviewer && <td>{item.reviewer ?? "–"}</td>}
                  {showPendency && (
                    <td>
                      <PendencyCell pendency={item.pendency} />
                    </td>
                  )}
                  {showSignature && (
                    <td>
                      <SignatureCell signature={item.signature} />
                    </td>
                  )}
                  {showActions && (
                    <td className={styles.actionCell}>
                      {acting.has(item.source_code) ? (
                        <span className={styles.acting} role="status">
                          {acting.get(item.source_code)}
                        </span>
                      ) : (
                        contractActionRules
                          .available({
                            status: status.id,
                            signature: item.signature,
                          })
                          .map((action) => (
                            <button
                              key={action.id}
                              type="button"
                              className={styles.actionButton}
                              onClick={() => onAction(item, action)}
                              aria-label={`${action.label}: ${describeUnit(item)}`}
                            >
                              {action.label}
                            </button>
                          ))
                      )}
                    </td>
                  )}
                  {onRefresh && (
                    <td className={styles.refreshCell}>
                      <RefreshButton
                        item={item}
                        busy={refreshing.has(item.source_code)}
                        animate={justRefreshed.has(item.source_code)}
                        readingAt={list.latestReading.finished_at}
                        onRefresh={onRefresh}
                      />
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

// Reads this one contract again. It spins while it works and turns into a check mark once the contract
// was read after the reading; the time is in its tooltip, so the row keeps its height.
function RefreshButton({ item, busy, animate, readingAt, onRefresh }) {
  const unit = describeUnit(item);
  const refreshedAt =
    item.refreshed_at && Date.parse(item.refreshed_at) > Date.parse(readingAt)
      ? formatMoment(item.refreshed_at)
      : null;
  const done = refreshedAt !== null && !busy;

  return (
    <button
      type="button"
      className={
        done ? `${styles.refreshButton} ${styles.done}` : styles.refreshButton
      }
      onClick={() => onRefresh(item)}
      disabled={busy}
      aria-label={
        busy
          ? `Atualizando ${unit}`
          : done
            ? `Atualizar ${unit}, atualizado ${refreshedAt}`
            : `Atualizar ${unit}`
      }
      title={
        done
          ? `Atualizado ${refreshedAt}. Clique para atualizar de novo.`
          : "Atualizar só este contrato: status, pendência e assinatura"
      }
    >
      <svg
        className={busy ? styles.refreshIconBusy : styles.refreshIcon}
        viewBox="0 0 20 20"
        aria-hidden="true"
        focusable="false"
      >
        <path
          d="M16 10a6 6 0 1 1-1.76-4.24M16 4v3.5h-3.5"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
      {done && (
        <svg
          className={
            animate
              ? `${styles.checkIcon} ${styles.checkIconPop}`
              : styles.checkIcon
          }
          viewBox="0 0 20 20"
          aria-hidden="true"
          focusable="false"
        >
          <path
            d="M4.5 10.5l3.5 3.5 7.5-8"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      )}
    </button>
  );
}

// Asked before anything changes in the source system: what happens, to which contract
function ConfirmAction({ item, action, onConfirm, onCancel }) {
  const dialog = useRef(null);
  const unit = describeUnit(item);

  useEffect(() => {
    dialog.current?.showModal();
  }, []);

  return (
    <dialog
      ref={dialog}
      className={styles.confirm}
      aria-labelledby="confirm-title"
      onCancel={onCancel}
    >
      <h2 id="confirm-title" className={styles.confirmTitle}>
        {action.id === "approve"
          ? `Aprovar ${unit}?`
          : `Mandar ${unit} para assinatura?`}
      </h2>
      <p>
        {item.development} · corretor {item.broker ?? "–"} · código{" "}
        {item.source_code}
      </p>
      <p>
        {action.id === "approve"
          ? `O contrato é aprovado no sistema de origem, em nome do usuário do Terene. Antes, o Terene lê o contrato de novo e confere a assinatura do corretor e do comprador; faltando alguma, espera até ${contractActionRules.SIGNATURE_WAIT_MINUTES} minutos. Sem as duas, o contrato fica como está.`
          : "O contrato vai para assinatura no sistema de origem, em nome do usuário do Terene, com os signatários que o sistema marca. Os links vão por e-mail para quem assina."}
      </p>
      <div className={styles.confirmActions}>
        <button
          type="button"
          className={layout.secondaryButton}
          onClick={onCancel}
        >
          Cancelar
        </button>
        <button type="button" className={layout.button} onClick={onConfirm}>
          {action.label}
        </button>
      </div>
    </dialog>
  );
}

// The notice after an action, by how it ended
function describeOutcome(unit, action) {
  if (action.status === "done") {
    return {
      approved: {
        tone: "success",
        text: `${unit} foi aprovado no sistema de origem.`,
      },
      sent: {
        tone: "success",
        text: `${unit} foi mandado para assinatura.`,
      },
      kept: {
        tone: "warning",
        text: `${unit} não foi aprovado: o corretor e o comprador não assinaram em ${contractActionRules.SIGNATURE_WAIT_MINUTES} minutos. O contrato ficou como estava.`,
      },
    }[action.result];
  }

  return {
    tone: "warning",
    text: `${unit}: ${action.error?.message ?? "a ação não terminou."} ${action.error?.action ?? ""}`.trim(),
  };
}

function SignatureCell({ signature }) {
  const state = signatureStatus.find(signature.state);

  return (
    <>
      <span className={styles.state}>
        <span
          className={styles.dot}
          style={{ backgroundColor: state.color }}
          aria-hidden="true"
        />
        {state.label}
      </span>
      {signature.checked_at && (
        <span className={styles.checked}>
          {`verificado em ${formatMoment(signature.checked_at)}`}
        </span>
      )}
      {signature.error && (
        <span className={styles.checkError}>
          <AlertIcon tone="warning" className={styles.checkErrorIcon} />
          {signature.state === "unavailable"
            ? signature.error
            : "A última consulta falhou; vale o que foi visto antes."}
        </span>
      )}
    </>
  );
}

function describePosition(list) {
  if (!list?.latestReading) {
    return "Nenhuma leitura concluída ainda.";
  }

  const total = Object.values(list.status_counts).reduce(
    (sum, count) => sum + count,
    0,
  );

  const position = `Posição de ${formatMoment(list.latestReading.position_at)} · ${countOf(total, "contrato", "contratos")}`;

  // The title names the development, so the city goes here
  return list.city && list.development
    ? `${list.city} · ${position}`
    : position;
}

function hrefFor({
  city = null,
  development = null,
  status = null,
  signature = null,
  search = null,
}) {
  const query = new URLSearchParams(
    Object.entries({
      cidade: city,
      empreendimento: development,
      status,
      assinatura: signature,
      busca: search?.trim(),
    }).filter(([, value]) => value),
  ).toString();

  return query ? `/contratos?${query}` : "/contratos";
}

function single(value) {
  return (Array.isArray(value) ? value[0] : value) || undefined;
}

// "QD 74 LT 2", or the identifier when it does not follow the pattern
function describeUnit(item) {
  return item.block === null
    ? item.identifier
    : `QD ${item.block} LT ${item.lot}`;
}

function isReadingChats(reading) {
  return (
    reading !== null &&
    reading !== undefined &&
    reading.chat_total !== null &&
    reading.chat_finished_at === null
  );
}

function isRunning(candidate) {
  return candidate?.status === "queued" || candidate?.status === "running";
}
