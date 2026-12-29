import Head from "next/head";
import Link from "next/link";
import { useRouter } from "next/router";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  countOf,
  formatAge,
  formatInteger,
  formatMoment,
  listNames,
} from "#components/format.js";
import ChipRow from "#components/chip-row.js";
import { groupByDevelopment } from "#components/contract-groups.js";
import DistributeDialog, {
  describeDistribution,
} from "#components/distribution.js";
import ForbiddenPage from "#components/forbidden-page.js";
import NoCities from "#components/no-cities.js";
import { AlertIcon, Notice } from "#components/notice.js";
import PendencyCell, {
  LastMessage,
  pendencyLine,
} from "#components/pendency-cell.js";
import Picker from "#components/picker.js";
import PlacePickers from "#components/place-pickers.js";
import { placeOf } from "#components/queue-refresh.js";
import SearchBox from "#components/search-box.js";
import TopBar from "#components/top-bar.js";
import controller from "#infra/controller.js";
import { ServiceError, ValidationError } from "#infra/errors.js";
import authorization from "#models/authorization.js";
import contract from "#models/contract.js";
import contractActionRules from "#models/contract-action-rules.js";
import contractSearch from "#models/contract-search.js";
import contractStatus from "#models/contract-status.js";
import integrationStatus from "#models/integration-status.js";
import reviewRules from "#models/review-rules.js";
import signatureStatus from "#models/signature-status.js";
import styles from "../styles/contracts.module.css";
import layout from "../styles/layout.module.css";

const POLL_INTERVAL_MS = 2_000;
// While a sweep or the reading of the chats runs, the list reloads this often to show what is done
const REFRESH_INTERVAL_MS = 15_000;
// A sweep still queued after this long means the worker is probably off
const QUEUE_HINT_MS = 10_000;
// The refresh of one contract takes half a minute or more: the worker sends one request at a time, with
// a pause between two (infra/source.js), and its requests take turns with the ones of a reading or a
// sweep on its way. Past this long it is given up on the screen.
const CONTRACT_REFRESH_POLL_MS = 1_000;
const CONTRACT_REFRESH_LIMIT_MS = 5 * 60_000;
// An action reads the contract before and after its write, sending to be signed may take a minute and
// sending to the ERP a few; past this long without the action moving on (in the queue, then running),
// the screen stops following it
const CONTRACT_ACTION_LIMIT_MS = 10 * 60_000;
// Between a contract's menu and the row's buttons, and between it and the window's edge; a menu taller
// than the room left scrolls, never shorter than MENU_MIN_HEIGHT_PX
const MENU_GAP_PX = 6;
const MENU_EDGE_PX = 8;
const MENU_MIN_HEIGHT_PX = 160;
// The review bot reads the registration and its attachments, one contract at a time, a request at a
// time; past this long the open menu stops waiting for its opinion
const BOT_CHECK_LIMIT_MS = 10 * 60_000;
// The reasons of the bot's opinion the menu shows; the others are counted
const BOT_REASONS_SHOWN = 2;
// After "Aprovar com pendência" with "Depois, mandar para assinatura", the worker queues the request to
// sign in a moment; past this long the screen stops waiting for it
const FOLLOW_UP_LIMIT_MS = 30_000;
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
      integration: single(query.integracao),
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
  // The open menu: { code, data, reading, error }; data is what the API says the contract has now
  const [menu, setMenu] = useState(null);
  // The contract whose menu is open, for what goes on after the menu is closed
  const openMenuCode = useRef(null);
  // The review bot, while its opinions are measured against the reviewers: whoever may send contracts
  // to it has it check a contract on its way when its menu opens
  const canCheck = authorization.can(user, "create:bot_review");

  // Whichever way the menu closes, what was following it stops
  useEffect(() => {
    openMenuCode.current = menu?.code ?? null;
  }, [menu?.code]);
  // The action waiting for the person to confirm it: { item, entry, data }
  const [confirming, setConfirming] = useState(null);
  const seesNoCity = authorization.visibleCities(user)?.length === 0;
  // "Distribuir": the contracts awaiting review handed out among the attendants, for whoever may change
  // contracts and sees the attendants. Of the city chosen, or of all of them (null).
  const distributionCities = distributionCitiesOf(list);
  const canDistribute =
    canAct &&
    authorization.canSeeReviewers(user) &&
    list?.status === "awaiting" &&
    list.contracts.length > 0 &&
    // A development is handed out in its city, never in two that have one with the same name
    (list.development === null || distributionCities !== null);
  // "Atualizar fila": the refresh of the review queue being followed, and what went wrong with the last
  const [queueRefresh, setQueueRefresh] = useState(
    () => list?.review_queue?.active ?? null,
  );
  const [queueRefreshError, setQueueRefreshError] = useState(null);
  // The window open, and the distribution being followed to its last contract
  const [distributing, setDistributing] = useState(false);
  const [distribution, setDistribution] = useState(null);

  // A change of address cancels one that is still on its way: while the list the person clicked on is
  // coming, nothing on this page changes the address by itself. `router` is new once it comes, so the
  // effects below run again.
  const leaving = useRef(false);

  useEffect(() => {
    const start = () => {
      leaving.current = true;
    };
    const end = () => {
      leaving.current = false;
    };

    router.events.on("routeChangeStart", start);
    router.events.on("routeChangeComplete", end);
    router.events.on("routeChangeError", end);

    return () => {
      router.events.off("routeChangeStart", start);
      router.events.off("routeChangeComplete", end);
      router.events.off("routeChangeError", end);
    };
  }, [router.events]);

  // The router of the latest render, for what goes on for minutes: by its end the person may be in
  // another list, which is the one to load again
  const latestRouter = useRef(router);

  useEffect(() => {
    latestRouter.current = router;
  }, [router]);

  // The address follows the search box without loading the list again, so a reload or a shared link
  // keeps it
  useEffect(() => {
    const wanted = search.trim();

    if ((single(router.query.busca) ?? "") === wanted) {
      return undefined;
    }

    const timer = setTimeout(() => {
      if (leaving.current) {
        return;
      }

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
      if (!leaving.current) {
        router.replace(router.asPath, undefined, { scroll: false });
      }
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

  // Opens a contract's menu: what the last reading saw comes at once, and the contract is read again
  // (status, chat, signature and, awaiting review, who may receive it) for the menu to show it as it is
  async function openMenu(item) {
    if (menu?.code === item.source_code) {
      setMenu(null);
      return;
    }

    const code = item.source_code;
    const update = (changes) =>
      setMenu((previous) =>
        previous?.code === code ? { ...previous, ...changes } : previous,
      );
    const load = async () => {
      try {
        const response = await fetch(
          `/api/v1/contract-actions?source_code=${code}`,
        );
        const body = await response.json();
        update(response.ok ? { data: body, error: null } : { error: body });
        return response.ok ? body : null;
      } catch {
        update({ error: { message: "O servidor do Terene não respondeu." } });
        return null;
      }
    };

    const askBot = async () => {
      try {
        await fetch("/api/v1/bot-reviews", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ source_codes: [code], reuse_recent: true }),
        });
      } catch {
        // The menu shows the opinion the bot has, and the actions do not wait for it
      }
    };

    openMenuCode.current = code;
    setMenu({ code, data: null, reading: canRefresh, error: null });

    // The bot reads the contract again and its registration, in its own queue, while the menu reads
    // the contract; a contract it checked a few minutes ago is not checked again
    if (canCheck && reviewRules.statuses.includes(item.status)) {
      await askBot();
    }

    let data = await load();

    if (canRefresh) {
      await refreshContract(item);
      update({ reading: false });
      data = await load();
    }

    const giveUpAt = Date.now() + BOT_CHECK_LIMIT_MS;

    while (
      mounted.current &&
      openMenuCode.current === code &&
      ["queued", "running"].includes(data?.bot?.check?.status) &&
      Date.now() < giveUpAt
    ) {
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));

      if (openMenuCode.current === code) {
        data = await load();
      }
    }
  }

  // Asks the worker to change the contract in the source system and follows it to the end, and the
  // action that comes after it ("Depois, mandar para assinatura") too
  async function runAction(item, entry, options = {}) {
    const unit = describeUnit(item);
    const action = contractActionRules.find(entry.id);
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
    const follow = async (first) => {
      let current = first;
      // The actions run one at a time: one waiting behind a slow one gets its own time once it starts
      let movedAt = Date.now();

      while (["queued", "running", "waiting"].includes(current.status)) {
        if (!mounted.current) {
          return null;
        }

        if (Date.now() - movedAt > CONTRACT_ACTION_LIMIT_MS) {
          throw {
            message: "A ação está demorando mais que o normal.",
            action:
              "Daqui a pouco, confira o contrato com o botão Atualizar. O worker está ligado?",
          };
        }

        mark(
          current.status === "queued"
            ? "Na fila · lendo de novo…"
            : contractActionRules.find(current.action).running,
        );
        await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
        const polled = await fetch(`/api/v1/contract-actions/${current.id}`);
        const next = await polled.json();

        if (!polled.ok) {
          throw next;
        }

        if (next.status !== current.status) {
          movedAt = Date.now();
        }

        current = next;
      }

      return current;
    };

    setConfirming(null);
    setMenu(null);
    mark("Na fila · lendo de novo…");

    try {
      const response = await fetch("/api/v1/contract-actions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          source_code: item.source_code,
          action: action.id,
          status_seen: options.statusSeen,
          ...(options.assignee && { assignee: options.assignee }),
          ...(options.thenCollect && { then_collect: true }),
          // Who the menu showed with a contract in review, and what was confirmed besides the action
          ...(action.holder &&
            options.reviewerSeen && { reviewer_seen: options.reviewerSeen }),
          ...(options.confirmed && { confirmed: true }),
        }),
      });
      const created = await response.json();

      if (!response.ok) {
        throw created;
      }

      const finished = await follow(created);

      if (finished === null) {
        return;
      }

      notify(describeOutcome(unit, finished));

      // The request to sign comes as an action of its own, which the worker queues once the approval
      // is done
      if (finished.status === "done" && finished.then_collect) {
        let first = finished;
        const giveUpAt = Date.now() + FOLLOW_UP_LIMIT_MS;

        while (!first.followed_by && Date.now() < giveUpAt) {
          mark("Na fila · lendo de novo…");
          await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
          const polled = await fetch(`/api/v1/contract-actions/${first.id}`);
          first = await polled.json();

          if (!polled.ok) {
            throw first;
          }
        }

        if (!first.followed_by) {
          throw {
            message:
              "aprovado com pendência, mas o pedido de assinatura não entrou na fila.",
            action: "Abra o menu e escolha Enviar para assinatura.",
          };
        }

        const next = await fetch(
          `/api/v1/contract-actions/${first.followed_by}`,
        );
        const sent = await follow(await next.json());

        if (sent) {
          notify(describeOutcome(unit, sent, finished));
        }
      }

      await router.replace(router.asPath, undefined, { scroll: false });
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

  // Follows a distribution to its last contract: each row says what goes on with it meanwhile. Then the
  // queue of its cities is read again, and the notice says who received how many, what did not go and what
  // is already back in the queue.
  async function followDistribution(started) {
    const codes = new Set(started.actions.map((action) => action.source_code));
    const mark = (current) =>
      setActingContracts((previous) => {
        const next = new Map(
          [...previous].filter(([code]) => !codes.has(code)),
        );

        for (const action of current?.actions ?? []) {
          if (["queued", "running", "waiting"].includes(action.status)) {
            next.set(
              action.source_code,
              action.status === "queued" ? "Na fila…" : "Direcionando…",
            );
          }
        }

        return next;
      });
    const notify = (notice) =>
      setRefreshNotices((previous) => [
        ...previous.filter((other) => other.code !== "distribution"),
        { code: "distribution", ...notice },
      ]);
    const finished = (current) =>
      current.counts.total - current.counts.queued - current.counts.running;
    let current = started;
    let progressAt = Date.now();

    setDistributing(false);
    setDistribution(current);

    try {
      while (current.status === "running") {
        if (!mounted.current) {
          return;
        }

        // Each contract takes its own time; with none finished for this long, the worker is not on it
        if (Date.now() - progressAt > CONTRACT_ACTION_LIMIT_MS) {
          throw {
            message: "A distribuição está demorando mais que o normal.",
            action:
              "Daqui a pouco, recarregue a página para ver os contratos. O worker está ligado?",
          };
        }

        mark(current);
        await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
        const polled = await fetch(
          `/api/v1/contract-distributions/${current.id}`,
        );
        const body = await polled.json();

        if (!polled.ok) {
          throw body;
        }

        if (finished(body) !== finished(current)) {
          progressAt = Date.now();
        }

        current = body;
        setDistribution(current);
      }

      if (canRefresh) {
        mark(null);
        setDistribution(null);
        setQueueRefreshError(await refreshQueue({ cities: current.cities }));

        if (!mounted.current) {
          return;
        }

        const seen = await fetch(
          `/api/v1/contract-distributions/${current.id}`,
        );

        if (seen.ok) {
          current = await seen.json();
        }
      }

      notify(describeDistribution(current, { left: started.left }));
      const { current: here } = latestRouter;
      await here.replace(here.asPath, undefined, { scroll: false });
    } catch (error) {
      notify({
        tone: "warning",
        text: `${error?.message ?? "O servidor do Terene não respondeu."} ${error?.action ?? ""}`.trim(),
      });
    } finally {
      if (mounted.current) {
        mark(null);
        setDistribution(null);
      }
    }
  }

  // Follows a refresh of the review queue to its last city, reloading the list as each city is done.
  // Gives null, or what went wrong.
  async function followQueueRefresh(started) {
    const doneCities = ({ cities }) =>
      (cities ?? []).filter((city) => city.status === "done").length;
    const reload = async () => {
      if (!leaving.current) {
        const { current: here } = latestRouter;
        await here.replace(here.asPath, undefined, { scroll: false });
      }
    };
    let current = started;
    let progressAt = Date.now();

    setQueueRefresh(current);

    try {
      while (isRunning(current)) {
        if (Date.now() - progressAt > CONTRACT_ACTION_LIMIT_MS) {
          throw {
            message: "A atualização da fila está demorando mais que o normal.",
            action:
              "Daqui a pouco, recarregue a página para ver os contratos. O worker está ligado?",
          };
        }

        await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));

        if (!mounted.current) {
          return null;
        }

        const polled = await fetch(
          `/api/v1/review-queue-refreshes/${current.id}`,
        );
        const body = await polled.json();

        if (!polled.ok) {
          throw body;
        }

        const advanced = doneCities(body) !== doneCities(current);

        if (advanced || body.status !== current.status) {
          progressAt = Date.now();
        }

        current = body;
        setQueueRefresh(current);

        if (advanced && isRunning(current)) {
          await reload();
        }
      }

      // The cities read before a failure are saved
      await reload();
      return current.error;
    } catch (error) {
      return {
        message: error?.message ?? "O servidor do Terene não respondeu.",
        action: error?.action,
      };
    } finally {
      if (mounted.current) {
        setQueueRefresh(null);
      }
    }
  }

  // Reads the review queue again: of some cities, by name, or of every one the account sees. With
  // forDistribution, also who may receive the contracts and what each one has in review. Gives null, or
  // what went wrong.
  async function refreshQueue({ cities = null, forDistribution = false }) {
    setQueueRefreshError(null);

    try {
      const response = await fetch("/api/v1/review-queue-refreshes", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...(cities && { cities }),
          ...(forDistribution && { for_distribution: true }),
        }),
      });
      const body = await response.json();

      return response.ok ? await followQueueRefresh(body) : body;
    } catch {
      return {
        message: "O servidor do Terene não respondeu.",
        action: "Confira a conexão e tente de novo.",
      };
    }
  }

  // The one on its way when the page opened
  const openedWith = useRef(queueRefresh);
  const follow = useRef(followQueueRefresh);

  useEffect(() => {
    const started = openedWith.current;
    openedWith.current = null;

    if (started) {
      follow.current(started).then((error) => {
        if (mounted.current) {
          setQueueRefreshError(error);
        }
      });
    }
  }, []);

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
      <TopBar user={user} />
      <main className={`${layout.page} ${layout.wide}`}>
        <header className={styles.header}>
          <div className={styles.heading}>
            <h1 className={layout.title}>Contratos</h1>
            {!seesNoCity && (
              <p className={layout.position}>{describePosition(list)}</p>
            )}
          </div>
          {list?.latestReading && !seesNoCity && (
            <>
              <PlacePickers
                data={list}
                hrefFor={(place) =>
                  hrefFor({ ...place, search, status: list.status })
                }
              />
              <SearchBox
                className={styles.searchBox}
                value={search}
                onChange={setSearch}
                placeholder={
                  authorization.canSeeReviewers(user)
                    ? "Corretor, atendente, QD 12, código"
                    : "Corretor, QD 12, código"
                }
              />
            </>
          )}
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
            <StatusTabs list={list} search={search} />

            {list.signature && (
              <SweepNotices
                list={list}
                activeSweep={activeSweep}
                queueHint={queueHint}
                requestError={requestError}
                canSweep={canSweep}
              />
            )}

            {status.withChat && <ChatProgress reading={list.latestReading} />}

            {status.inQueue && queueRefresh && !distributing && (
              <QueueProgress refresh={queueRefresh} />
            )}

            {status.inQueue && queueRefreshError && (
              <Notice tone="warning">
                {`Não deu para atualizar a fila. ${queueRefreshError.message} ${queueRefreshError.action ?? ""}`.trim()}
              </Notice>
            )}

            {distribution && (
              <Notice tone="info">
                {`Distribuindo os contratos de ${listNames(distribution.cities)}: ${distribution.counts.total - distribution.counts.queued - distribution.counts.running} de ${formatInteger(distribution.counts.total)}. Um de cada vez.`}
              </Notice>
            )}

            {refreshNotices.map((notice) => (
              <Notice key={notice.code} tone={notice.tone}>
                {notice.text}
              </Notice>
            ))}

            <ContractTable
              list={list}
              showReviewer={authorization.canSeeReviewers(user)}
              search={search}
              status={status}
              sweeping={activeSweep !== null}
              busy={requesting || refreshing || sweepRunning}
              onSweep={canSweep ? startSweep : null}
              refreshing={refreshingContracts}
              justRefreshed={justRefreshed}
              onRefresh={canRefresh ? refreshContract : null}
              acting={actingContracts}
              menu={menu}
              onMenu={canAct ? openMenu : null}
              onRefreshQueue={
                canRefresh && status.inQueue
                  ? async () =>
                      setQueueRefreshError(
                        await refreshQueue({
                          cities: list.city && [list.city],
                        }),
                      )
                  : null
              }
              refreshingQueue={queueRefresh !== null}
              onDistribute={canDistribute ? () => setDistributing(true) : null}
              distributing={distributing || distribution !== null}
              onCloseMenu={() => setMenu(null)}
              onPick={(item, entry, data) => {
                setMenu(null);
                setConfirming({ item, entry, data });
              }}
            />
          </>
        )}

        {distributing && (
          <DistributeDialog
            cities={distributionCities}
            development={list.development}
            canMark={authorization.can(user, "update:attendant")}
            refresh={queueRefresh}
            onRefreshQueue={
              canRefresh
                ? () =>
                    refreshQueue({
                      cities: distributionCities,
                      forDistribution: true,
                    })
                : null
            }
            onStarted={followDistribution}
            onCancel={() => setDistributing(false)}
          />
        )}

        {confirming && (
          <ConfirmAction
            item={confirming.item}
            entry={confirming.entry}
            data={confirming.data}
            onConfirm={(options) =>
              runAction(confirming.item, confirming.entry, {
                ...options,
                statusSeen: confirming.data.status,
                reviewerSeen: confirming.data.reviewer,
              })
            }
            onCancel={() => setConfirming(null)}
          />
        )}
      </main>
    </>
  );
}

// The statuses as tabs, each with its count. On a small screen they scroll sideways, with the one open
// in sight.
function StatusTabs({ list, search }) {
  const strip = useRef(null);
  const counts = list.status_counts;
  const statuses = contractStatus.list.filter(
    (status) =>
      !status.outOfTotals &&
      (status.main || counts[status.id] > 0 || status.id === list.status),
  );

  useEffect(() => {
    const tab = strip.current?.querySelector('[aria-current="page"]');

    if (tab) {
      strip.current.scrollLeft =
        tab.offsetLeft - (strip.current.clientWidth - tab.offsetWidth) / 2;
    }
  }, [list.status]);

  return (
    <nav ref={strip} className={styles.tabs} aria-label="Status">
      {statuses.map((status) => (
        <Link
          key={status.id}
          href={hrefFor({
            search,
            city: list.city,
            development: list.development,
            status: status.id,
          })}
          scroll={false}
          className={styles.tab}
          aria-current={list.status === status.id ? "page" : undefined}
        >
          <span
            className={styles.dot}
            style={{ backgroundColor: status.color }}
            aria-hidden="true"
          />
          {status.label}
          <span className={styles.tabCount}>
            {formatInteger(counts[status.id] ?? 0)}
          </span>
        </Link>
      ))}
    </nav>
  );
}

// What there is to say about the check of the signatures: the one in progress, the one that stopped and
// the first one still to come
function SweepNotices({
  list,
  activeSweep,
  queueHint,
  requestError,
  canSweep,
}) {
  const latestSweep = list.latestSweep;
  const done = list.latestDoneSweep;
  // No sweep ever finished. A list of contracts none of which was checked is not enough: a new contract
  // or a search can show one even after many sweeps.
  const neverChecked = !done && list.signature_counts.all > 0;

  return (
    <>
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
          {canSweep
            ? "Clique em Verificar assinaturas. A primeira verificação leva uns 20 minutos, e a lista vai se preenchendo enquanto isso."
            : "As assinaturas ainda não foram verificadas. A verificação roda toda madrugada, depois da leitura."}
        </Notice>
      )}

      {done?.unknown_signers > 0 && (
        <Notice tone="warning">
          {`${countOf(done.unknown_signers, "signatário veio", "signatários vieram")} com grupo ou status que o perfil não conhece. Eles contam como assinatura pendente até o perfil apontado por SOURCE_PROFILE ser atualizado.`}
        </Notice>
      )}
    </>
  );
}

// Which approved contracts are in the ERP, above the signatures: the filters that have contracts, none
// while the integration was never seen. Each one opens on every signature, for the count to be what it
// shows, and "Todos" on the list as the tab opens it.
function IntegrationFilters({ list, search }) {
  const counts = list.integration_counts;
  const chosen = list.integration !== integrationStatus.defaultFilter;

  if (counts.missing + counts.integrated === 0 && !chosen) {
    return null;
  }

  const items = integrationStatus.filters
    .filter(
      ({ id }) =>
        id === integrationStatus.defaultFilter ||
        counts[id] > 0 ||
        id === list.integration,
    )
    .map((filter) => ({
      key: filter.id,
      label: filter.label,
      count: counts[filter.id],
      href: hrefFor({
        search,
        city: list.city,
        development: list.development,
        status: list.status,
        integration:
          filter.id === integrationStatus.defaultFilter ? null : filter.id,
      }),
      current: list.integration === filter.id,
    }));

  return (
    <div className={styles.signatures}>
      <div className={styles.signatureChips}>
        <ChipRow label="Integração" items={items} />
      </div>
      <Picker
        label="Integração"
        short="Integração: todas"
        className={styles.signaturePicker}
        items={items}
      />
    </div>
  );
}

// Where the signatures stand, above the list: the filters that have contracts (chips, or a list to open
// on a small screen) and the button that looks again, for whoever may search (onSweep)
function SignatureFilters({ list, search, sweeping, busy, onSweep }) {
  const counts = list.signature_counts;
  const all = signatureStatus.findFilter("all");
  const items = [
    all,
    ...signatureStatus.filters.filter(
      (filter) =>
        filter !== all &&
        (counts[filter.id] > 0 || filter.id === list.signature),
    ),
  ].map((filter) => ({
    key: filter.id,
    label: filter.label,
    count: counts[filter.id] ?? 0,
    href: hrefFor({
      search,
      city: list.city,
      development: list.development,
      status: list.status,
      signature: filter.id,
      integration: integrationOf(list),
    }),
    current: list.signature === filter.id,
  }));

  return (
    <div className={styles.signatures}>
      <div className={styles.signatureChips}>
        <ChipRow label="Assinatura" items={items} />
      </div>
      <Picker
        label="Assinatura"
        short="Assinatura: todas"
        className={styles.signaturePicker}
        items={items}
      />
      {onSweep && (
        <button
          type="button"
          className={styles.sweepButton}
          onClick={onSweep}
          disabled={busy}
        >
          {sweeping ? "Verificando…" : "Verificar assinaturas"}
        </button>
      )}
    </div>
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

// How far the refresh of the review queue is
function QueueProgress({ refresh }) {
  if (refresh.status === "queued") {
    return <Notice tone="info">Atualização da fila pedida ao worker.</Notice>;
  }

  return (
    <Notice tone="info">
      {`Atualizando a fila de conferência${placeOf(refresh)}. A lista abaixo se atualiza sozinha.`}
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

// The contracts by development, the filters of the signature above them. Each development says its city
// while every city shows, and how many contracts it has, or how many the search found. The refresh
// button of each row is there for whoever may search (onRefresh), and the menu of the changes in the
// source system for whoever may (onMenu), in the statuses that have them. On a small screen each row
// turns into a card (styles/contracts.module.css).
function ContractTable({
  list,
  showReviewer,
  search,
  status,
  sweeping,
  busy,
  onSweep,
  refreshing,
  justRefreshed,
  onRefresh,
  acting,
  menu,
  onMenu,
  onRefreshQueue,
  refreshingQueue,
  onDistribute,
  distributing,
  onCloseMenu,
  onPick,
}) {
  const searching = contractSearch.isActive(search);
  const contracts = contractSearch.filter(list.contracts, search);
  const groups = groupByDevelopment(contracts);
  const totals = new Map(
    groupByDevelopment(list.contracts).map((group) => [
      group.key,
      group.contracts.length,
    ]),
  );
  const showCity = list.city === null && list.cities.length > 1;
  const showPendency = status.withChat === true;
  const showSignature = list.signature !== null;
  const showWait = status.inQueue === true;
  const filter = showSignature
    ? signatureStatus.findFilter(list.signature)
    : null;
  const title =
    [
      integrationOf(list) &&
        integrationStatus.findFilter(list.integration).label,
      filter && filter.id !== "all" && filter.label,
    ]
      .filter(Boolean)
      .join(" · ") || status.label;
  // The menu of the changes in the source system, next to "Atualizar"
  const showMenu =
    onMenu !== null &&
    contractActionRules.actions.some(
      (action) =>
        action.statuses.includes(status.id) ||
        action.elsewhere?.statuses.includes(status.id),
    );
  const showActions = onRefresh !== null || showMenu;
  const columnCount =
    3 +
    [
      showReviewer,
      showPendency,
      showPendency,
      showSignature,
      showWait,
      showActions,
    ].filter(Boolean).length;
  // "18", or "2 de 18" while searching
  const countOfFound = (found, total) =>
    searching
      ? `${formatInteger(found)} de ${formatInteger(total)}`
      : formatInteger(total);

  return (
    <section className={styles.list} aria-labelledby="list-title">
      {/* The tab and the filter chosen say it on the screen */}
      <h2 id="list-title" className={styles.visuallyHidden}>
        {title}{" "}
        {`${countOfFound(contracts.length, list.contracts.length)} ${list.contracts.length === 1 ? "contrato" : "contratos"}`}
      </h2>

      {list.integration && <IntegrationFilters list={list} search={search} />}

      {showSignature && (
        <SignatureFilters
          list={list}
          search={search}
          sweeping={sweeping}
          busy={busy}
          onSweep={onSweep}
        />
      )}

      {(onRefreshQueue || onDistribute) && (
        <div className={styles.listTools}>
          {onRefreshQueue && (
            <button
              type="button"
              className={styles.sweepButton}
              onClick={onRefreshQueue}
              disabled={refreshingQueue}
              title="Ler de novo só os contratos aguardando e em conferência"
            >
              {refreshingQueue ? "Atualizando…" : "Atualizar fila"}
            </button>
          )}
          {onDistribute && (
            <button
              type="button"
              className={styles.sweepButton}
              onClick={onDistribute}
              disabled={distributing}
            >
              Distribuir
            </button>
          )}
        </div>
      )}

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
                <th scope="col">Código</th>
                <th scope="col">Identificador</th>
                <th scope="col">Corretor</th>
                {showReviewer && <th scope="col">Atendente</th>}
                {showPendency && <th scope="col">Pendência</th>}
                {showPendency && <th scope="col">Última mensagem</th>}
                {showSignature && <th scope="col">Assinatura</th>}
                {showWait && <th scope="col">Espera</th>}
                {showActions && (
                  <th scope="col">
                    <span className={styles.visuallyHidden}>
                      {showMenu ? "Ações" : "Atualizar"}
                    </span>
                  </th>
                )}
              </tr>
            </thead>
            {groups.map((group) => (
              <tbody key={group.key}>
                <tr className={styles.group}>
                  <th scope="rowgroup" colSpan={columnCount}>
                    <strong>{group.development}</strong>{" "}
                    {showCity && group.city && (
                      <span className={styles.groupCity}>{group.city}</span>
                    )}{" "}
                    <span className={styles.groupCount}>
                      {countOfFound(
                        group.contracts.length,
                        totals.get(group.key),
                      )}
                      <span className={styles.groupWord}>
                        {totals.get(group.key) === 1
                          ? " contrato"
                          : " contratos"}
                      </span>
                    </span>
                  </th>
                </tr>
                {group.contracts.map((item) => (
                  <tr key={item.source_code} className={styles.contract}>
                    {/* The contract's code in the source system, to search for it there */}
                    <td className={styles.code}>{item.source_code}</td>
                    <td className={styles.unit}>{describeUnit(item)}</td>
                    <td className={styles.broker}>{item.broker ?? "–"}</td>
                    {showReviewer && (
                      <td
                        className={
                          item.reviewer
                            ? styles.reviewer
                            : item.returned_from
                              ? `${styles.reviewer} ${styles.returned}`
                              : `${styles.reviewer} ${styles.nobody}`
                        }
                      >
                        {item.reviewer ??
                          (item.returned_from
                            ? `estava com ${item.returned_from}`
                            : "–")}
                      </td>
                    )}
                    {showPendency && (
                      <td className={styles.pendency}>
                        <PendencyCell
                          pendency={item.pendency}
                          lastMessage={false}
                        />
                      </td>
                    )}
                    {showPendency && (
                      <td className={styles.lastMessage}>
                        <LastMessage pendency={item.pendency} />
                      </td>
                    )}
                    {showSignature && (
                      <td className={styles.signature}>
                        <SignatureCell signature={item.signature} />
                        <IntegrationLine item={item} />
                      </td>
                    )}
                    {showWait && (
                      <td
                        className={styles.wait}
                        title={`Enviado em ${formatMoment(item.sent_at)}`}
                      >
                        {formatAge(item.waiting_days)}
                      </td>
                    )}
                    {showActions && (
                      <td className={styles.actions}>
                        <div className={styles.rowActions}>
                          {showMenu &&
                            (acting.has(item.source_code) ? (
                              <span className={styles.acting} role="status">
                                {acting.get(item.source_code)}
                              </span>
                            ) : (
                              <MenuButton
                                item={item}
                                open={menu?.code === item.source_code}
                                onMenu={onMenu}
                              />
                            ))}
                          {onRefresh && (
                            <RefreshButton
                              item={item}
                              busy={refreshing.has(item.source_code)}
                              animate={justRefreshed.has(item.source_code)}
                              readingAt={list.latestReading.finished_at}
                              onRefresh={onRefresh}
                            />
                          )}
                          {showMenu && menu?.code === item.source_code && (
                            <ActionsMenu
                              item={item}
                              menu={menu}
                              seesReviewers={showReviewer}
                              onPick={onPick}
                              onClose={onCloseMenu}
                            />
                          )}
                        </div>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            ))}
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

// The three dots next to "Atualizar": the contract's menu
function MenuButton({ item, open, onMenu }) {
  const unit = describeUnit(item);

  return (
    <button
      type="button"
      className={styles.refreshButton}
      onClick={() => onMenu(item)}
      aria-haspopup="menu"
      aria-expanded={open}
      aria-label={`Ações: ${unit}`}
      title="Aprovar, mandar para assinatura e outras ações no sistema de origem"
    >
      <svg
        className={styles.refreshIcon}
        viewBox="0 0 20 20"
        aria-hidden="true"
        focusable="false"
      >
        <circle cx="4.5" cy="10" r="1.6" fill="currentColor" />
        <circle cx="10" cy="10" r="1.6" fill="currentColor" />
        <circle cx="15.5" cy="10" r="1.6" fill="currentColor" />
      </svg>
    </button>
  );
}

// What can be done to the contract in the source system, each with what it does or why not. It shows
// what the last reading saw while the contract is read again, and then what was just read. It is fixed
// on the screen next to the row's buttons, so the table's scroll never cuts it, and opens above them
// when there is no room below.
function ActionsMenu({ item, menu, seesReviewers, onPick, onClose }) {
  const element = useRef(null);
  const [position, setPosition] = useState(null);
  const unit = describeUnit(item);
  const { data } = menu;
  const entries = data
    ? contractActionRules.menu({
        status: data.status,
        signatureState: data.signature.state,
        pendencyLine: pendencyLine(data.pendency),
        city: item.city,
        reviewer: data.reviewer,
        seesReviewers,
        integrationState: data.integration?.state,
        writes: data.writes,
      })
    : [];
  const busy = data?.active_action ?? null;

  useEffect(() => {
    const onKey = (event) => {
      if (event.key === "Escape") {
        onClose();
      }
    };
    // A click anywhere but on the row's buttons closes it
    const onPointer = (event) => {
      if (!element.current?.parentElement.contains(event.target)) {
        onClose();
      }
    };

    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointer);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointer);
    };
  }, [onClose]);

  // Next to the row's buttons, wherever they are now: again when the menu's content changes, when the
  // page scrolls and when the window changes size
  useLayoutEffect(() => {
    const place = () => {
      const menuElement = element.current;

      if (!menuElement) {
        return;
      }

      const anchor = menuElement.parentElement.getBoundingClientRect();
      const { clientWidth, clientHeight } = document.documentElement;
      // The room on each side, and the menu's whole height: where neither fits it, it scrolls
      const below = clientHeight - anchor.bottom - MENU_GAP_PX - MENU_EDGE_PX;
      const above = anchor.top - MENU_GAP_PX - MENU_EDGE_PX;
      const up = below < menuElement.scrollHeight && above > below;
      const next = {
        right: Math.round(clientWidth - anchor.right),
        maxHeight: Math.max(MENU_MIN_HEIGHT_PX, Math.floor(up ? above : below)),
        ...(up
          ? { bottom: Math.round(clientHeight - anchor.top + MENU_GAP_PX) }
          : { top: Math.round(anchor.bottom + MENU_GAP_PX) }),
      };

      setPosition((previous) =>
        previous &&
        previous.right === next.right &&
        previous.maxHeight === next.maxHeight &&
        previous.top === next.top &&
        previous.bottom === next.bottom
          ? previous
          : next,
      );
    };

    place();
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => {
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
    };
  }, [menu.data, menu.reading, menu.error]);

  return (
    <div
      ref={element}
      role="menu"
      aria-label={`Ações de ${unit}`}
      className={styles.menu}
      style={position ?? { visibility: "hidden" }}
    >
      <p className={styles.menuState} role="status">
        {menu.error
          ? `${menu.error.message} ${menu.error.action ?? ""}`.trim()
          : menu.reading
            ? "Lendo o contrato de novo…"
            : data?.refreshed_at
              ? `Lido em ${formatMoment(data.refreshed_at)}`
              : "Como a última leitura viu"}
      </p>
      {busy && (
        <p className={styles.menuState}>
          {`${contractActionRules.find(busy.action).label} em andamento: espere terminar.`}
        </p>
      )}
      {data?.bot?.opinion && <BotOpinion bot={data.bot} />}
      {entries.map((entry) => (
        <button
          key={entry.id}
          type="button"
          role="menuitem"
          className={styles.menuItem}
          disabled={!entry.allowed || busy !== null}
          onClick={() => onPick(item, entry, data)}
          aria-label={entry.label}
          aria-describedby={`menu-${item.source_code}-${entry.id}`}
        >
          {entry.label}
          <span
            id={`menu-${item.source_code}-${entry.id}`}
            className={
              entry.id === "approve_with_pending"
                ? `${styles.menuNote} ${styles.menuNoteOneLine}`
                : styles.menuNote
            }
            title={entry.note}
          >
            {entry.note}
          </span>
        </button>
      ))}
    </div>
  );
}

// The review bot's opinion of a contract on its way, with how it was reached: in the bot's queue, being
// checked (the registration and its attachments read again), checked or failed. Until the bot checks
// it, the opinion is the one from the latest audit of the registration, with the chat and the
// signature the menu just read.
function BotOpinion({ bot }) {
  const { opinion, check } = bot;
  const verdict = reviewRules.findVerdict(opinion.verdict);
  const reasons = opinion.reasons.map((reason) => reviewRules.describe(reason));
  const shown = reasons.slice(0, BOT_REASONS_SHOWN);
  const hidden = reasons.length - shown.length;
  let state;

  if (check?.status === "queued") {
    state = "Na fila do bot…";
  } else if (check?.status === "running") {
    state = "O bot está conferindo o cadastro…";
  } else if (check?.status === "failed") {
    state =
      `O bot não conseguiu conferir: ${check.error?.message ?? "erro desconhecido."}`.trim();
  } else if (check?.status === "done") {
    state = `Conferido pelo bot em ${formatMoment(check.finished_at)}`;
  } else {
    state = opinion.audited_at
      ? `Cadastro lido em ${formatMoment(opinion.audited_at)}`
      : "Cadastro ainda não auditado";
  }

  return (
    <div className={styles.menuBot} role="status" aria-label="Parecer do bot">
      <p className={styles.menuBotVerdict}>
        <span
          className={styles.dot}
          style={{ backgroundColor: verdict.color }}
          aria-hidden="true"
        />
        Bot: {verdict.label}
      </p>
      {shown.length > 0 && (
        <p className={styles.menuNote}>
          {shown.join(" · ")}
          {hidden > 0 ? ` · +${hidden}` : ""}
        </p>
      )}
      <p className={styles.menuNote}>{state}</p>
    </div>
  );
}

const CONFIRM_TEXTS = {
  assign: {
    title: (unit) => `Direcionar ${unit}?`,
    text: ({ city }) =>
      `O contrato vai para o atendimento do assistente escolhido, no sistema de origem, em nome do usuário do Terene. A lista é a do grupo de conferência${city ? ` de ${city}` : " da cidade"}.`,
    button: "Direcionar",
  },
  approve: {
    title: (unit) => `Aprovar ${unit}?`,
    text: () =>
      "O contrato é aprovado no sistema de origem, em nome do usuário do Terene. Antes, o Terene lê o contrato de novo e confere a assinatura do corretor e do comprador.",
    button: "Aprovar",
  },
  approve_with_pending: {
    title: (unit) => `Aprovar com pendência ${unit}?`,
    text: () =>
      "O contrato passa a Aprovado com pendência no sistema de origem, em nome do usuário do Terene. Antes, o Terene lê o contrato de novo e confere que o status não mudou.",
    button: "Aprovar com pendência",
  },
  collect_signature: {
    title: (unit) => `Mandar ${unit} para assinatura?`,
    text: () =>
      "O contrato vai para assinatura no sistema de origem, em nome do usuário do Terene, para todos os signatários que o sistema marca, na ordem dele. Os links vão por e-mail para quem assina.",
    button: "Enviar para assinatura",
  },
  release: {
    title: (unit) => `Devolver ${unit} para a fila?`,
    text: () =>
      "O contrato volta para Aguardando conferência, sem atendente, no sistema de origem, em nome do usuário do Terene. Antes, o Terene lê o contrato de novo e confere que ele continua com a mesma pessoa.",
    button: "Devolver para a fila",
  },
  integrate: {
    title: (unit) => `Integrar ${unit} com o ERP?`,
    text: () =>
      "O contrato é mandado para o ERP pelo sistema de origem, em nome do usuário do Terene, uma vez só. Pode levar alguns minutos, e a linha do contrato mostra o andamento. Se ele já estiver no ERP, de um envio anterior, só o vínculo é registrado.",
    button: "Integrar com o ERP",
  },
  cancel_signature: {
    title: (unit) => `Cancelar a assinatura de ${unit}?`,
    text: ({ request }) =>
      `Como está hoje: ${request}. O pedido é cancelado no sistema de origem, em nome do usuário do Terene, e os links mandados por e-mail deixam de valer. Antes, o Terene lê o pedido de novo e confere que ele continua como está.`,
    button: "Cancelar assinatura",
    back: "Voltar",
  },
};

// What an action asks to be confirmed besides itself (entry.confirm), in the words of its checkbox
function describeExtra(entry, data) {
  if (entry.confirm === "holder") {
    return data.reviewer
      ? `Tirar o contrato de ${data.reviewer}`
      : "Tirar o contrato de quem está com ele";
  }

  return entry.confirm === "undone"
    ? "A integração anterior foi desfeita. Integrar de novo."
    : null;
}

// Asked before anything changes in the source system: what happens, to which contract. "Direcionar
// atendimento" picks the attendant here, never the one who has the contract already; "Aprovar com
// pendência" may send it to be signed after. Taking a contract from who has it, or sending again to the
// ERP one whose integration was undone, takes a second confirmation, in a checkbox.
function ConfirmAction({ item, entry, data, onConfirm, onCancel }) {
  const dialog = useRef(null);
  const unit = describeUnit(item);
  const texts = CONFIRM_TEXTS[entry.id];
  const people = (data.attendants?.people ?? []).filter(
    (person) => person.name !== data.reviewer,
  );
  const [assignee, setAssignee] = useState(() => people[0]?.code ?? null);
  const [thenCollect, setThenCollect] = useState(false);
  const extra = describeExtra(entry, data);
  const [confirmed, setConfirmed] = useState(false);
  const missingList = entry.id === "assign" && people.length === 0;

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
        {texts.title(unit)}
      </h2>
      <p>
        {item.development} · corretor {item.broker ?? "–"} · código{" "}
        {item.source_code}
      </p>
      <p>
        {texts.text({
          city: item.city,
          request: contractActionRules.describeRequest(data.signature.state),
        })}
      </p>
      {entry.id === "assign" &&
        (missingList ? (
          <p className={styles.muted}>
            A lista de quem pode receber o contrato ainda não foi lida. Feche e
            abra o menu de novo.
          </p>
        ) : (
          <label className={styles.confirmField}>
            Para quem
            <select
              value={assignee ?? ""}
              onChange={(event) => setAssignee(Number(event.target.value))}
            >
              {people.map((person) => (
                <option key={person.code} value={person.code}>
                  {person.online ? `${person.name} · online` : person.name}
                </option>
              ))}
            </select>
          </label>
        ))}
      {entry.id === "approve_with_pending" && (
        <label className={styles.confirmCheck}>
          <input
            type="checkbox"
            checked={thenCollect}
            onChange={(event) => setThenCollect(event.target.checked)}
          />
          Depois, mandar para assinatura
        </label>
      )}
      {extra && (
        <label className={styles.confirmCheck}>
          <input
            type="checkbox"
            checked={confirmed}
            onChange={(event) => setConfirmed(event.target.checked)}
          />
          {extra}
        </label>
      )}
      <div className={styles.confirmActions}>
        <button
          type="button"
          className={layout.secondaryButton}
          onClick={onCancel}
        >
          {texts.back ?? "Cancelar"}
        </button>
        <button
          type="button"
          className={layout.button}
          disabled={missingList || (extra !== null && !confirmed)}
          onClick={() => onConfirm({ assignee, thenCollect, confirmed })}
        >
          {texts.button}
        </button>
      </div>
    </dialog>
  );
}

// The notice after an action, by how it ended. "before": the approval a request to sign came after.
function describeOutcome(unit, action, before = null) {
  if (action.status === "done") {
    const text = {
      approved: `${unit} foi aprovado no sistema de origem.`,
      approved_with_pending: action.then_collect
        ? `${unit} foi aprovado com pendência. Agora, o pedido de assinatura.`
        : `${unit} foi aprovado com pendência no sistema de origem.`,
      sent: before
        ? `${unit} foi aprovado com pendência e mandado para assinatura.`
        : `${unit} foi mandado para assinatura.`,
      assigned: `${unit} foi direcionado a ${action.assignee_name}.`,
      released: `${unit} voltou para a fila: Aguardando conferência, sem atendente.`,
      integrated: `${unit} foi integrado com o ERP.`,
      already_integrated: `Já existia no ERP: ${unit} teve só o vínculo registrado, sem novo envio.`,
      cancelled: `O pedido de assinatura de ${unit} foi cancelado.`,
      kept: `${unit} não foi aprovado: o corretor e o comprador não assinaram a tempo. O contrato ficou como estava.`,
    }[action.result];

    return { tone: action.result === "kept" ? "warning" : "success", text };
  }

  return {
    tone: "warning",
    text: `${unit}: ${before ? "aprovado com pendência, mas o pedido de assinatura não foi. " : ""}${action.error?.message ?? "a ação não terminou."} ${action.error?.action ?? ""}`.trim(),
  };
}

function SignatureCell({ signature }) {
  const state = signatureStatus.find(signature.state);

  return (
    <>
      <span
        className={styles.state}
        title={
          signature.checked_at
            ? `Verificada em ${formatMoment(signature.checked_at)}`
            : undefined
        }
      >
        <span
          className={styles.dot}
          style={{ backgroundColor: state.color }}
          aria-hidden="true"
        />
        {state.label}
      </span>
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

// Under the signature, only what is out of place: an approved contract that is not in the ERP
function IntegrationLine({ item }) {
  if (!integrationStatus.missing.includes(item.integration?.state)) {
    return null;
  }

  const state = integrationStatus.find(item.integration.state);

  return (
    <span
      className={`${styles.state} ${styles.integration}`}
      title={[
        item.approved_at && `Aprovado em ${formatMoment(item.approved_at)}`,
        `Verificada em ${formatMoment(item.integration.checked_at)}`,
      ]
        .filter(Boolean)
        .join(" · ")}
    >
      <span
        className={styles.dot}
        style={{ backgroundColor: state.color }}
        aria-hidden="true"
      />
      {state.label}
    </span>
  );
}

// The integration filter chosen, for the links that keep it; null for the default one
function integrationOf(list) {
  return list.integration === integrationStatus.defaultFilter
    ? null
    : list.integration;
}

// "Posição de 15/12 às 20h19 · assinaturas de 15/12 às 20h33", the second in the statuses that have them.
// In the review queue, "Posição de 15/12 às 03h10 · fila de 15/12 às 14h32" once it was read on its own.
function describePosition(list) {
  if (!list?.latestReading) {
    return "Nenhuma leitura concluída ainda.";
  }

  const position = `Posição de ${formatMoment(list.latestReading.position_at)}`;

  if (
    list.review_queue &&
    list.review_queue.position_at !== list.latestReading.position_at
  ) {
    return `${position} · fila de ${formatMoment(list.review_queue.position_at)}`;
  }

  if (!list.signature) {
    return position;
  }

  return list.latestDoneSweep
    ? `${position} · assinaturas de ${formatMoment(list.latestDoneSweep.finished_at)}`
    : `${position} · assinaturas ainda não verificadas`;
}

function hrefFor({
  city = null,
  development = null,
  status = null,
  signature = null,
  integration = null,
  search = null,
}) {
  const query = new URLSearchParams(
    Object.entries({
      cidade: city,
      empreendimento: development,
      status,
      integracao: integration,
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

// The cities "Distribuir" hands out, by name: the one chosen, or the only one there is; null for all of
// them. A development chosen without its city takes the city its contracts are in.
function distributionCitiesOf(list) {
  if (list?.city) {
    return [list.city];
  }

  const names = list?.development
    ? [...new Set(list.contracts.map((item) => item.city))]
    : (list?.cities ?? []).map(({ name }) => name);

  return names.length === 1 ? names : null;
}

function isRunning(candidate) {
  return candidate?.status === "queued" || candidate?.status === "running";
}
