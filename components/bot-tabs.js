import {
  formatDollars,
  formatInteger,
  formatMoment,
} from "#components/format.js";
import PageTabs from "#components/page-tabs.js";

// The bot's page in five tabs, each its own address (pages/bot/): the dashboard, with what to do now and
// how the bot is doing; send contracts to the bot and follow its queue; the bot's opinion of the
// contracts on their way; the audit of the approved ones, the quality control of the review; and the
// contracts it attends by itself, step by step, each step with a person's go-ahead.
const TABS = [
  { id: "dashboard", label: "Painel", path: "/bot" },
  { id: "check", label: "Conferir", path: "/bot/conferir" },
  { id: "opinion", label: "Parecer", path: "/bot/parecer" },
  { id: "audit", label: "Auditoria dos aprovados", path: "/bot/auditoria" },
  { id: "attend", label: "Atendimento", path: "/bot/atendimento" },
];

// The title, the line under it, the tabs with their counts and the line of the tab open, with its
// action. The line under the title is the same in every tab: when the contracts shown were read
// (positionAt), the nightly round and the vision model. overview comes from botReview.overview, null where the page
// has no numbers to show; summary, when given, is a newer one (the queue two of the tabs follow).
export default function BotHeader({
  current,
  overview = null,
  summary = overview?.summary ?? null,
  positionAt = null,
  place = null,
  pickers = null,
  line = null,
  action = null,
}) {
  const numbers = overview && summary;

  return (
    <PageTabs
      title="Bot de conferência"
      position={
        numbers ? describe(positionAt, summary, overview.nightly) : null
      }
      label="Partes do bot"
      tabs={TABS.map((tab) => ({
        ...tab,
        note: numbers ? noteOf(tab.id, overview, summary) : null,
      }))}
      current={current}
      place={place}
      pickers={pickers}
      line={line}
      action={action}
    />
  );
}

// "2 na fila", "3 podem aprovar", "9 com achados hoje", "1 espera o seu ok"
function noteOf(tab, overview, summary) {
  if (tab === "dashboard") {
    return null;
  }

  if (tab === "attend") {
    return overview.waiting > 0
      ? `${formatInteger(overview.waiting)} ${overview.waiting === 1 ? "espera" : "esperam"} o seu ok`
      : null;
  }

  if (tab === "check") {
    return `${formatInteger(summary.queued + summary.running)} na fila`;
  }

  if (tab === "opinion") {
    return overview.ready === 1
      ? "1 pode aprovar"
      : `${formatInteger(overview.ready)} podem aprovar`;
  }

  return `${formatInteger(overview.findings)} com achados hoje`;
}

// "Posição de 08/12 às 17h30 · rodada às 3h · Haiku 5.5, US$ 0,55 no mês": the line under the title. The
// queue is in the tab Conferir and the contracts checked today in the Painel, so they are not repeated.
function describe(positionAt, summary, nightly) {
  const { vision } = summary;
  const cost =
    vision.cost_this_month === null
      ? null
      : `${formatDollars(vision.cost_this_month)} no mês`;

  return [
    positionAt && `Posição de ${formatMoment(positionAt)}`,
    nightlyText(nightly),
    vision.label && [vision.label, cost].filter(Boolean).join(", "),
  ]
    .filter(Boolean)
    .join(" · ");
}

// "rodada às 3h"
function nightlyText(nightly) {
  return nightly
    ? `rodada às ${nightlyTime(nightly)}`
    : "rodada da madrugada desligada";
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
