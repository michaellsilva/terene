import { formatInteger } from "#components/format.js";
import PageTabs from "#components/page-tabs.js";

// The bot's page in three tabs, each its own address (pages/bot/): send contracts to the bot and follow
// its queue, the bot's opinion of the contracts on their way, and the audit of the approved ones, the
// quality control of the review.
const TABS = [
  { id: "check", label: "Conferir", path: "/bot" },
  { id: "opinion", label: "Parecer", path: "/bot/parecer" },
  { id: "audit", label: "Auditoria dos aprovados", path: "/bot/auditoria" },
];

// The title, the numbers of the bot, the tabs with their counts and the line of the tab open, with its
// action. overview comes from botReview.overview, null where the page has no numbers to show; summary,
// when given, is a newer one (the queue the "Conferir" tab follows).
export default function BotHeader({
  current,
  overview = null,
  summary = overview?.summary ?? null,
  place = null,
  line = null,
  action = null,
}) {
  const numbers = overview && summary;

  return (
    <PageTabs
      title="Bot de conferência"
      position={numbers ? describe(summary, overview.nightly) : null}
      label="Partes do bot"
      tabs={TABS.map((tab) => ({
        ...tab,
        note: numbers ? noteOf(tab.id, overview, summary) : null,
      }))}
      current={current}
      place={place}
      line={line}
      action={action}
    />
  );
}

// "2 na fila", "3 podem aprovar", "9 com achados"
function noteOf(tab, overview, summary) {
  if (tab === "check") {
    return `${formatInteger(summary.queued + summary.running)} na fila`;
  }

  if (tab === "opinion") {
    return overview.ready === 1
      ? "1 pode aprovar"
      : `${formatInteger(overview.ready)} podem aprovar`;
  }

  return `${formatInteger(overview.findings)} com achados`;
}

// "3 na fila · 962 conferidos hoje · rodada às 3h · Haiku 5.5, US$ 0,55 no mês": the numbers of the
// bot in one line, under the title, so the tabs and their lists stand out
function describe(summary, nightly) {
  const { vision } = summary;
  const cost =
    vision.cost_this_month === null
      ? null
      : `US$ ${vision.cost_this_month.toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} no mês`;

  return [
    `${formatInteger(summary.queued + summary.running)} na fila`,
    `${formatInteger(summary.done_today + summary.audited_today)} conferidos hoje`,
    nightly
      ? `rodada às ${nightlyTime(nightly)}`
      : "rodada da madrugada desligada",
    vision.label && [vision.label, cost].filter(Boolean).join(", "),
  ]
    .filter(Boolean)
    .join(" · ");
}

// "3h" or "2h30" from the schedule "0 3 * * *"
function nightlyTime(nightly) {
  const daily = /^(\d{1,2}) (\d{1,2}) \* \* \*$/.exec(nightly.cron.trim());

  if (!daily) {
    return nightly.cron;
  }

  const minute = Number(daily[1]);

  return `${Number(daily[2])}h${minute > 0 ? String(minute).padStart(2, "0") : ""}`;
}
