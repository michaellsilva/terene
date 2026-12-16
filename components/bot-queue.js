import { useRouter } from "next/router";
import { useCallback, useEffect, useState } from "react";
import { formatInteger } from "#components/format.js";
import { Notice } from "#components/notice.js";
import styles from "../styles/bot.module.css";

// What the tabs of the bot's page that follow its queue share (pages/bot/index.js, the dashboard, and
// pages/bot/conferir.js): the queue, read again while contracts wait, sending contracts to it and the
// warning when the worker is not there.

// While contracts wait or are being checked, the queue is read again this often
const POLL_MS = 4_000;
const NO_REVIEWS = [];
// What the page says when the worker is not there to check what is sent: nothing while it is
const WORKER_WARNINGS = {
  paused:
    "O worker está parado pelo botão de pânico: um contrato mandado agora termina com falha.",
  quiet:
    "O worker está sem sinal: os contratos mandados esperam até ele voltar.",
  stopped:
    "O worker está desligado: os contratos mandados esperam até ele voltar.",
  never:
    "O worker nunca foi ligado: os contratos mandados esperam até ele ligar.",
};

// The queue the page came with ({ reviews, summary }), kept up to date: while contracts wait or are
// checked it is read again, and when it empties the page is loaded again, for the last opinions.
export function useBotQueue(pageReviews = NO_REVIEWS, pageSummary = null) {
  const router = useRouter();
  const [queue, setQueue] = useState({
    reviews: pageReviews,
    summary: pageSummary,
  });
  // New filters bring a new page: the queue comes with it
  const [loaded, setLoaded] = useState(pageReviews);

  if (loaded !== pageReviews) {
    setLoaded(pageReviews);
    setQueue({ reviews: pageReviews, summary: pageSummary });
  }

  const active = queue.reviews.some(isActive);

  const reload = useCallback(async () => {
    try {
      const response = await fetch("/api/v1/bot-reviews");

      if (!response.ok) {
        return null;
      }

      const body = await response.json();
      setQueue(body);
      return body;
    } catch {
      return null;
    }
  }, []);

  useEffect(() => {
    if (!active) {
      return undefined;
    }

    let stopped = false;
    const timer = setInterval(async () => {
      const body = await reload();

      if (!stopped && body && !body.reviews.some(isActive)) {
        router.replace(router.asPath, undefined, { scroll: false });
      }
    }, POLL_MS);

    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [active, reload, router]);

  return { queue, setQueue, reload };
}

// Sends contracts to the bot. Gives whether they went and the line for the page: { sent, notice }.
export async function sendToBot(sourceCodes) {
  try {
    const response = await fetch("/api/v1/bot-reviews", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source_codes: sourceCodes }),
    });
    const body = await response.json();

    return response.ok
      ? { sent: true, notice: { tone: "success", text: sentText(body) } }
      : {
          sent: false,
          notice: { tone: "critical", text: `${body.message} ${body.action}` },
        };
  } catch {
    return {
      sent: false,
      notice: {
        tone: "critical",
        text: "Não deu para falar com o Terene. Confira a internet e tente de novo.",
      },
    };
  }
}

export function WorkerWarning({ state }) {
  return WORKER_WARNINGS[state] ? (
    <Notice tone="warning">{WORKER_WARNINGS[state]}</Notice>
  ) : null;
}

// "1 conferindo · 2 na fila"
export function queueText(summary) {
  return `${formatInteger(summary.running)} conferindo · ${formatInteger(summary.queued)} na fila`;
}

export function Dot({ color, label, strong = false }) {
  return (
    <span className={strong ? styles.state : styles.verdict}>
      <span
        className={styles.dot}
        style={{ backgroundColor: color }}
        aria-hidden="true"
      />
      {strong ? <strong>{label}</strong> : label}
    </span>
  );
}

// A contract waiting or being checked
export function ActiveState({ item }) {
  return item.status === "running" ? (
    <Dot color="#257de0" label="Conferindo" />
  ) : (
    <Dot color="#9ba6a2" label="Na fila" />
  );
}

export function isActive(item) {
  return item.status === "queued" || item.status === "running";
}

export function unitOf(item) {
  return item.block !== null
    ? `QD ${item.block} LT ${item.lot}`
    : item.identifier;
}

function sentText({ queued, already }) {
  const sent =
    queued === 1
      ? "1 contrato foi para a fila do bot."
      : `${formatInteger(queued)} contratos foram para a fila do bot.`;
  const waiting =
    already === 0
      ? ""
      : already === 1
        ? " 1 já estava na fila."
        : ` ${formatInteger(already)} já estavam na fila.`;

  return queued === 0 ? waiting.trim() : `${sent}${waiting}`;
}
