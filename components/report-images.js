import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ImageResponse } from "next/og";
import { inkOn } from "#components/colors.js";
import {
  countOf,
  formatAge,
  formatDate,
  formatDayKey,
  formatInteger,
  formatMoment,
  formatName,
  formatShare,
  weekdayOf,
} from "#components/format.js";
import contractStatus from "#models/contract-status.js";
import pendencyKind from "#models/pendency-kind.js";
import signatureStatus from "#models/signature-status.js";

// The 1080x1350 images of the reports, for sharing in a chat, as the posts the team used to make by
// hand. Server only: the route /api/v1/report-images renders them with next/og, which takes flexbox
// and a subset of CSS (every element with more than one child says display: flex).
const WIDTH = 1080;
const HEIGHT = 1350;
const INK = "#191919";
const SECONDARY = "#5c5c5c";
const HAIRLINE = "#e3e3e3";
const GREEN = contractStatus.find("approved").color;
const ORANGE = contractStatus.find("pending").color;
const SIGNED = signatureStatus.find("signed").color;
// Rows that fit under the cards and above the footer
const MAX_DAYS = 7;
const MAX_ROWS = 15;
const NAME_LENGTH = 30;
const FONT_WEIGHTS = [400, 600, 700, 800];

let fonts;

// Inter, from the @fontsource package; next.config.js takes these files along to the server
function loadFonts() {
  fonts ??= Promise.all(
    FONT_WEIGHTS.map(async (weight) => ({
      name: "Inter",
      weight,
      style: "normal",
      data: await readFile(
        join(
          process.cwd(),
          "node_modules/@fontsource/inter/files",
          `inter-latin-${weight}-normal.woff`,
        ),
      ),
    })),
  );

  return fonts;
}

async function render(element) {
  const image = new ImageResponse(element, {
    width: WIDTH,
    height: HEIGHT,
    fonts: await loadFonts(),
  });

  return Buffer.from(await image.arrayBuffer());
}

// The summary of models/report.js: the statuses, then the approved ones without signatures, so one image
// tells how a city stands (signatures, from report.signatures, only for all the sending days). Without
// the signatures checked, or for one day, the sending days (or, for one day, the attendants, or the
// brokers for who may not see the attendants).
async function renderSummary(summary, signatures = null) {
  const main = summary.statuses.filter(
    (status) => contractStatus.find(status.id).main,
  );
  const busiest = Math.max(0, ...summary.by_day.map(({ total }) => total));
  const showSignatures =
    !summary.day && signatures?.checked_at && signatures.approved > 0;

  return render(
    <Frame
      city={cityOf(summary)}
      title="Conferência de"
      accent="contratos"
      accentColor={GREEN}
      subtitle={[
        summary.development,
        summary.day
          ? `enviados em ${formatDayKey(summary.day)}`
          : "todos os envios",
        `posição de ${formatMoment(summary.reading.finished_at)}`,
      ]
        .filter(Boolean)
        .join(" · ")}
      reading={summary.reading}
    >
      <CardRow
        cards={[
          {
            key: "total",
            label: summary.day ? "Enviados" : "Contratos",
            value: summary.total,
            note: summary.day ? formatDayKey(summary.day) : "na leitura",
            color: GREEN,
            strong: true,
          },
          ...main.map((status) => ({
            key: status.id,
            label: status.label,
            value: status.count,
            note: formatShare(status.count, summary.total),
            color: status.color,
          })),
        ]}
      />
      <Bar
        height={56}
        fontSize={22}
        max={summary.total}
        segments={summary.statuses}
        style={{ marginTop: 32, maxWidth: "100%" }}
      />
      <Legend items={summary.statuses} />
      {showSignatures ? (
        <Section
          title="Aprovados sem assinatura"
          note={[
            `${formatInteger(signatures.total)} de ${countOf(signatures.approved, "aprovado", "aprovados")} (${formatShare(signatures.total, signatures.approved)})`,
            signatures.unchecked > 0 &&
              `${formatInteger(signatures.unchecked)} sem verificação`,
          ]
            .filter(Boolean)
            .join(" · ")}
        >
          <LackingCards signatures={signatures} />
          <SignedBanner signed={signatures.signed} />
        </Section>
      ) : summary.by_day.length > 1 ? (
        <Section title="Envios por dia" note="e como cada dia está hoje">
          {summary.by_day.slice(-MAX_DAYS).map((day) => (
            <Row
              key={day.date}
              label={`${formatDayKey(day.date)} ${weekdayOf(day.date)}`}
              labelWidth={150}
              total={day.total}
              max={busiest}
              segments={segmentsOf(day.counts)}
            />
          ))}
        </Section>
      ) : summary.by_reviewer ? (
        <People
          title="Por atendente"
          rows={summary.by_reviewer}
          nobody="Sem atendente"
        />
      ) : (
        // For who may not see the attendants ("Vê atendentes"), the brokers in their place
        <People
          title="Por corretor"
          rows={summary.by_broker}
          nobody="Sem corretor"
        />
      )}
    </Frame>,
  );
}

// What the approved ones without signatures lack, the most common first
function LackingCards({ signatures }) {
  return (
    <CardRow
      cards={signatures.lacking.map((state, index) => ({
        key: state.id,
        label: state.label,
        value: state.count,
        note: state.hint,
        color: state.color,
        strong: index === 0,
      }))}
    />
  );
}

// The approved ones the broker and the buyer have signed, in a band under the cards
function SignedBanner({ signed }) {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        marginTop: 16,
        padding: "22px 28px",
        borderRadius: 18,
        backgroundColor: SIGNED,
        color: inkOn(SIGNED),
      }}
    >
      <span style={{ fontSize: 60, fontWeight: 800, lineHeight: 1 }}>
        {formatInteger(signed.total)}
      </span>
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          marginLeft: 28,
        }}
      >
        <span style={{ fontSize: 25, fontWeight: 700 }}>
          aprovados já assinados pelo corretor e pelo comprador
        </span>
        <span style={{ marginTop: 6, fontSize: 20 }}>
          {`${formatInteger(signed.company_only)} esperam só a empresa · ${countOf(signed.finished, "finalizado", "finalizados")}`}
        </span>
      </div>
    </div>
  );
}

// The people with the most contracts, each one's bar by status
function People({ title, rows, nobody }) {
  return (
    <Section title={title} note="os que estão com mais contratos">
      {rows.slice(0, MAX_DAYS).map((row) => (
        <Row
          key={row.name ?? "nobody"}
          label={shorten(formatName(row.name) ?? nobody)}
          labelWidth={330}
          total={row.total}
          max={rows[0]?.total ?? 0}
          segments={segmentsOf(row.counts)}
        />
      ))}
    </Section>
  );
}

// The pendências of models/report.js: what they wait for, then the brokers with two contracts or more
async function renderPendencies(pendencies) {
  const named = pendencies.brokers.filter(({ name }) => name !== null);
  const several = pendencies.brokers.filter(({ total }) => total > 1);
  const shown = several.slice(0, MAX_ROWS);
  const single = named.filter(({ total }) => total === 1);
  const hidden = several.length - shown.length;
  const kinds = pendencyKind.list.filter(
    (kind) => kind.id !== "unread" || pendencies.kinds.unread > 0,
  );

  return render(
    <Frame
      city={cityOf(pendencies)}
      title="Pendências por"
      accent="corretor"
      accentColor={ORANGE}
      subtitle={[
        pendencies.development,
        `${countOf(pendencies.total, "contrato", "contratos")} de ${countOf(named.length, "corretor", "corretores")}`,
        `posição de ${formatMoment(pendencies.reading.finished_at)}`,
      ]
        .filter(Boolean)
        .join(" · ")}
      reading={pendencies.reading}
    >
      <CardRow
        cards={kinds.map((kind) => ({
          key: kind.id,
          label: kind.label,
          value: pendencies.kinds[kind.id],
          note: `${formatShare(pendencies.kinds[kind.id], pendencies.total)} · ${kind.hint}`,
          color: kind.color,
          strong: kind.id === "document",
        }))}
      />
      <Section
        title="Contratos com pendência"
        note={
          hidden > 0
            ? `os ${shown.length} corretores com mais contratos`
            : "corretores com 2 ou mais contratos"
        }
      >
        {shown.map((broker) => (
          <Row
            key={broker.name ?? "nobody"}
            label={shorten(formatName(broker.name) ?? "Sem corretor")}
            labelWidth={330}
            total={broker.total}
            max={several[0]?.total ?? 0}
            after={ageOf(broker.oldest_days)}
            segments={kinds.map((kind) => ({
              id: kind.id,
              label: kind.label,
              color: kind.color,
              count: broker.kinds[kind.id],
            }))}
          />
        ))}
      </Section>
      {(hidden > 0 || single.length > 0) && (
        <div
          style={{
            display: "flex",
            marginTop: 16,
            fontSize: 19,
            lineHeight: 1.4,
            color: SECONDARY,
          }}
        >
          {hidden > 0
            ? `Mais ${countOf(hidden, "corretor", "corretores")} com 2 ou mais contratos e ${countOf(single.length, "corretor", "corretores")} com 1. A lista inteira está no Terene, em Pendências por corretor.`
            : `Com 1 contrato cada (${single.length}): ${listUpTo(
                single.map(({ name }) => formatName(name)),
                150,
              )}`}
        </div>
      )}
    </Frame>,
  );
}

// The approved contracts without signatures of models/report.js: what they lack, how many are signed,
// then the brokers with the most contracts lacking a signature
async function renderSignatures(signatures) {
  // The banner of the signed ones takes the room of three rows, and a second row of cards four more
  const maxRows = MAX_ROWS - 3 - (signatures.lacking.length > 3 ? 4 : 0);
  const shown = signatures.brokers.slice(0, maxRows);
  const rest = signatures.brokers.slice(maxRows);
  const restContracts = rest.reduce((sum, { total }) => sum + total, 0);

  return render(
    <Frame
      city={cityOf(signatures)}
      title="Aprovados sem"
      accent="assinatura"
      accentColor={ORANGE}
      subtitle={[
        signatures.development,
        `${formatInteger(signatures.total)} de ${countOf(signatures.approved, "aprovado", "aprovados")} (${formatShare(signatures.total, signatures.approved)})`,
        `posição de ${formatMoment(signatures.reading.finished_at)}`,
      ]
        .filter(Boolean)
        .join(" · ")}
      reading={signatures.reading}
    >
      <LackingCards signatures={signatures} />
      <SignedBanner signed={signatures.signed} />
      {shown.length > 0 && (
        <Section
          title="Por corretor"
          note="sem assinatura, de quantos aprovados"
        >
          {shown.map((broker) => (
            <Row
              key={broker.name ?? "nobody"}
              label={shorten(formatName(broker.name) ?? "Sem corretor")}
              labelWidth={330}
              total={broker.total}
              max={shown[0].total}
              after={`de ${formatInteger(broker.approved)}`}
              segments={signatures.lacking.map((state) => ({
                id: state.id,
                label: state.label,
                color: state.color,
                count: broker.states[state.id],
              }))}
            />
          ))}
        </Section>
      )}
      {(rest.length > 0 || signatures.unchecked > 0) && (
        <div
          style={{
            display: "flex",
            marginTop: 16,
            fontSize: 19,
            lineHeight: 1.4,
            color: SECONDARY,
          }}
        >
          {[
            rest.length === 1 &&
              `Outro corretor tem ${countOf(restContracts, "contrato", "contratos")}.`,
            rest.length > 1 &&
              `Os outros ${rest.length} corretores somam ${countOf(restContracts, "contrato", "contratos")}.`,
            signatures.unchecked > 0 &&
              `Mais ${countOf(signatures.unchecked, "aprovado", "aprovados")} sem verificação.`,
            "A lista inteira está em Aprovados sem assinatura.",
          ]
            .filter(Boolean)
            .join(" ")}
        </div>
      )}
    </Frame>,
  );
}

// The city first and big, in a band, then the title; the development, when one is chosen, opens the
// line under the title
function Frame({
  city,
  title,
  accent,
  accentColor,
  subtitle,
  reading,
  children,
}) {
  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        width: "100%",
        height: "100%",
        padding: "40px 72px 52px",
        backgroundColor: "#ffffff",
        color: INK,
        fontFamily: "Inter",
      }}
    >
      <div
        style={{
          display: "flex",
          alignSelf: "flex-start",
          alignItems: "center",
          height: 72,
          padding: "0 28px",
          borderRadius: 14,
          backgroundColor: GREEN,
          color: inkOn(GREEN),
          fontSize: 46,
          fontWeight: 800,
          letterSpacing: -0.5,
        }}
      >
        {city}
      </div>
      <div
        style={{
          display: "flex",
          marginTop: 12,
          fontSize: 56,
          fontWeight: 800,
          letterSpacing: -1.5,
          lineHeight: 1.05,
        }}
      >
        <span>{title}</span>
        <span style={{ marginLeft: 16, color: accentColor }}>{accent}</span>
      </div>
      <div
        style={{
          display: "flex",
          marginTop: 18,
          fontSize: 26,
          color: SECONDARY,
        }}
      >
        {subtitle}
      </div>
      <div
        style={{
          display: "flex",
          height: 3,
          margin: "30px 0 32px",
          backgroundColor: INK,
        }}
      />
      <div style={{ display: "flex", flexDirection: "column", flexGrow: 1 }}>
        {children}
      </div>
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          paddingTop: 18,
          borderTop: `1px solid ${HAIRLINE}`,
          fontSize: 18,
          color: SECONDARY,
        }}
      >
        <span>{`Fonte: leitura de ${formatMoment(reading.finished_at)}`}</span>
        <span style={{ letterSpacing: 3 }}>
          {formatDate(reading.finished_at)}
        </span>
      </div>
    </div>
  );
}

// Up to three cards a row
function CardRow({ cards }) {
  const perRow = Math.min(3, cards.length);
  const width = Math.floor((WIDTH - 144 - (perRow - 1) * 16) / perRow);

  return (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 16 }}>
      {cards.map((card) => (
        <div
          key={card.key}
          style={{
            display: "flex",
            flexDirection: "column",
            width,
            padding: "20px 24px",
            borderRadius: 18,
            border: card.strong ? "none" : `2px solid ${HAIRLINE}`,
            backgroundColor: card.strong ? card.color : "#ffffff",
            color: card.strong ? inkOn(card.color) : INK,
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              fontSize: 17,
              fontWeight: 600,
              letterSpacing: 2,
              textTransform: "uppercase",
            }}
          >
            {!card.strong && (
              <div
                style={{
                  display: "flex",
                  width: 14,
                  height: 14,
                  marginRight: 10,
                  borderRadius: 4,
                  backgroundColor: card.color,
                }}
              />
            )}
            <span>{card.label}</span>
          </div>
          <div
            style={{
              display: "flex",
              marginTop: 10,
              fontSize: 54,
              fontWeight: 800,
              lineHeight: 1,
            }}
          >
            {formatInteger(card.value)}
          </div>
          <div style={{ display: "flex", marginTop: 10, fontSize: 19 }}>
            {card.note}
          </div>
        </div>
      ))}
    </div>
  );
}

function Section({ title, note, children }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", marginTop: 36 }}>
      <div style={{ display: "flex", alignItems: "baseline" }}>
        <span style={{ fontSize: 34, fontWeight: 700 }}>{title}</span>
        <span style={{ marginLeft: 14, fontSize: 19, color: SECONDARY }}>
          {note}
        </span>
      </div>
      <div style={{ display: "flex", flexDirection: "column", marginTop: 14 }}>
        {children}
      </div>
    </div>
  );
}

// A name, its bar as long as its share of max, the total and, when given, a note after it
function Row({ label, labelWidth, total, max, segments, after }) {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        height: 36,
        fontSize: 20,
      }}
    >
      <span
        style={{
          display: "flex",
          flexShrink: 0,
          width: labelWidth,
          overflow: "hidden",
          whiteSpace: "nowrap",
        }}
      >
        {label}
      </span>
      <div
        style={{
          display: "flex",
          flexGrow: 1,
          flexBasis: 0,
          alignItems: "center",
        }}
      >
        <Bar
          height={26}
          fontSize={16}
          max={max}
          total={total}
          segments={segments}
        />
        <span style={{ marginLeft: 12, fontWeight: 800 }}>
          {formatInteger(total)}
        </span>
      </div>
      {after !== undefined && (
        <span
          style={{
            display: "flex",
            flexShrink: 0,
            justifyContent: "flex-end",
            width: 120,
            fontSize: 19,
            color: SECONDARY,
          }}
        >
          {after}
        </span>
      )}
    </div>
  );
}

// A bar split by its segments ({ id, label, color, count }), with the numbers inside the wide ones
function Bar({ height, fontSize, max, total, segments, style }) {
  const whole = total ?? segments.reduce((sum, { count }) => sum + count, 0);
  const share = max > 0 ? whole / max : 0;

  return (
    <div
      style={{
        display: "flex",
        width: `${Math.max(share * 100, 0.6)}%`,
        maxWidth: "88%",
        height,
        overflow: "hidden",
        borderRadius: 8,
        ...style,
      }}
    >
      {segments
        .filter(({ count }) => count > 0)
        .map((segment) => (
          <div
            key={segment.id}
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              flexGrow: segment.count,
              flexBasis: 0,
              backgroundColor: segment.color,
              color: inkOn(segment.color),
              fontSize,
              fontWeight: 700,
            }}
          >
            {segment.count / (max || whole) >= 0.05
              ? formatInteger(segment.count)
              : ""}
          </div>
        ))}
    </div>
  );
}

function Legend({ items }) {
  return (
    <div
      style={{
        display: "flex",
        flexWrap: "wrap",
        marginTop: 14,
        fontSize: 19,
        color: SECONDARY,
      }}
    >
      {items.map((item) => (
        <div
          key={item.id}
          style={{
            display: "flex",
            alignItems: "center",
            marginRight: 24,
            marginBottom: 6,
          }}
        >
          <div
            style={{
              display: "flex",
              width: 14,
              height: 14,
              marginRight: 8,
              borderRadius: 4,
              backgroundColor: item.color,
            }}
          />
          <span>{`${item.label} (${formatInteger(item.count)})`}</span>
        </div>
      ))}
    </div>
  );
}

function segmentsOf(counts) {
  return contractStatus.list
    .filter((status) => counts[status.id] > 0)
    .map((status) => ({
      id: status.id,
      label: status.label,
      color: status.color,
      count: counts[status.id],
    }));
}

// "há 5 dias", "hoje", or "–" with nothing open in the chat
function ageOf(days) {
  if (days === null) {
    return "–";
  }

  return days === 0 ? "hoje" : `há ${formatAge(days)}`;
}

// The city of the band on top: the one chosen, or "Todas as cidades"
function cityOf(report) {
  return report.city ?? "Todas as cidades";
}

// "Ricardo Alexandre Rodrigues…": whole words within NAME_LENGTH characters, without a "de" or "da"
// left at the end
function shorten(name) {
  if (name.length <= NAME_LENGTH) {
    return name;
  }

  let shown = name.split(" ")[0].slice(0, NAME_LENGTH - 1);

  for (const word of name.split(" ").slice(1)) {
    if (`${shown} ${word}`.length > NAME_LENGTH - 1) {
      break;
    }
    shown = `${shown} ${word}`;
  }

  return `${shown.replace(/ (da|das|de|do|dos|e)$/i, "")}…`;
}

// "A, B, C e mais 9", within about length characters
function listUpTo(names, length) {
  const shown = [];

  for (const name of names) {
    if ([...shown, name].join(", ").length > length && shown.length > 0) {
      break;
    }
    shown.push(name);
  }

  const rest = names.length - shown.length;
  return rest > 0
    ? `${shown.join(", ")} e mais ${rest}.`
    : `${shown.join(", ")}.`;
}

const reportImages = {
  renderSummary,
  renderPendencies,
  renderSignatures,
};

export default reportImages;
