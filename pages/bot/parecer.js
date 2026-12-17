import Head from "next/head";
import BotHeader from "#components/bot-tabs.js";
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
import { Cards } from "#components/report-parts.js";
import PlacePickers from "#components/place-pickers.js";
import TopBar from "#components/top-bar.js";
import controller from "#infra/controller.js";
import { ServiceError, ValidationError } from "#infra/errors.js";
import authorization from "#models/authorization.js";
import botReview from "#models/bot-review.js";
import contractStatus from "#models/contract-status.js";
import reviewRules from "#models/review-rules.js";
import review from "#models/review.js";
import lists from "../../styles/list.module.css";
import layout from "../../styles/layout.module.css";
import styles from "../../styles/report.module.css";

// The "Parecer" tab of the review bot's page (components/bot-tabs.js): the bot's opinion of each
// contract still on its way: can be approved, only the signature is left, a request looks answered,
// something is still to fix, or the bot cannot tell. For administrators while the opinions are measured
// against what the reviewers do.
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
    const opinions = review.listLatest({
      ...place,
      verdict: single(query.parecer),
    });
    const [list, overview] = await Promise.all([
      opinions,
      botReview.overview({ ...place, opinions }),
    ]);
    return { props: { list, overview, databaseError: null } };
  } catch (error) {
    // A filter that does not exist goes back to the page without filters
    if (error instanceof ValidationError) {
      return { redirect: { destination: "/bot/parecer", permanent: false } };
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

export default function Review({
  user,
  forbidden,
  list,
  overview = null,
  databaseError,
}) {
  if (forbidden) {
    return <ForbiddenPage user={user} title="Bot de conferência" />;
  }

  const seesNoCity = authorization.visibleCities(user)?.length === 0;

  return (
    <>
      <Head>
        <title>Terene · Parecer do bot</title>
      </Head>
      <TopBar user={user} />
      <main className={`${layout.page} ${layout.wide}`}>
        <BotHeader
          current="opinion"
          overview={list?.latestReading && !seesNoCity ? overview : null}
          place={list}
          pickers={
            list?.latestReading &&
            !seesNoCity && (
              <PlacePickers
                data={list}
                hrefFor={(place) =>
                  hrefFor({ ...place, verdict: list.verdict })
                }
              />
            )
          }
          line={list?.latestReading && !seesNoCity ? describe(list) : null}
        />

        {databaseError && (
          <Notice tone="critical">
            {`${databaseError.message} ${databaseError.action}`}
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
            {hasShadow(list.shadow) && <Shadow shadow={list.shadow} />}
            <ContractTable list={list} />
          </>
        )}
      </main>
    </>
  );
}

// The opinions: each choice is a link, so a filtered page can be shared
function Filters({ list }) {
  return (
    <div className={styles.filters}>
      <ChipRow
        label="Parecer"
        items={[
          ...reviewRules.verdicts.map((verdict) => ({
            key: verdict.id,
            label: verdict.label,
            color: verdict.color,
          })),
          { key: reviewRules.allVerdicts, label: "Todos" },
        ].map((verdict) => ({
          ...verdict,
          count: list.verdict_counts[verdict.key],
          href: hrefFor({
            city: list.city,
            development: list.development,
            verdict: verdict.key,
          }),
          current: list.verdict === verdict.key,
        }))}
      />
    </div>
  );
}

function cardsOf(list) {
  const all = list.verdict_counts[reviewRules.allVerdicts];

  return reviewRules.verdicts.map((verdict, index) => ({
    key: verdict.id,
    label: verdict.label,
    value: list.verdict_counts[verdict.id],
    note: `${formatShare(list.verdict_counts[verdict.id], all)} dos ${formatInteger(all)} em andamento`,
    color: verdict.color,
    strong: index === 0,
  }));
}

function hasShadow(shadow) {
  return (
    shadow !== null &&
    shadow.verdicts.some(
      ({ approved, turned_pendency: turned }) => approved + turned > 0,
    )
  );
}

// What the reviewers did with the contracts the bot had given an opinion of
function Shadow({ shadow }) {
  return (
    <section className={styles.section} aria-labelledby="shadow-title">
      <h2 id="shadow-title" className={styles.sectionTitle}>
        Parecer e conferentes
      </h2>
      <div className={styles.tableScroll}>
        <table className={styles.table}>
          <thead>
            <tr>
              <th scope="col">Parecer do bot</th>
              <th scope="col">Aprovados depois</th>
              <th scope="col">Com pendência depois</th>
            </tr>
          </thead>
          <tbody>
            {shadow.verdicts.map((counts) => (
              <tr key={counts.verdict}>
                <td>{reviewRules.findVerdict(counts.verdict).label}</td>
                <td className={styles.age}>{formatInteger(counts.approved)}</td>
                <td className={styles.age}>
                  {counts.verdict === "pendency"
                    ? "–"
                    : formatInteger(counts.turned_pendency)}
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
  const verdict =
    list.verdict === reviewRules.allVerdicts
      ? null
      : reviewRules.findVerdict(list.verdict);

  return (
    <section className={lists.list} aria-labelledby="list-title">
      <div className={lists.listHeader}>
        <h2 id="list-title" className={lists.listTitle}>
          {verdict?.label ?? "Todos os contratos"}
          <span className={lists.listCount}>
            {countOf(list.contracts.length, "contrato", "contratos")}
          </span>
        </h2>
      </div>

      {list.contracts.length === 0 ? (
        <p className={lists.listEmpty}>Nenhum contrato neste filtro.</p>
      ) : (
        <div className={lists.tableScroll}>
          <table className={lists.table}>
            <thead>
              <tr>
                <th scope="col" className={lists.unit}>
                  Código
                </th>
                {showCity && <th scope="col">Cidade</th>}
                {showDevelopment && <th scope="col">Empreendimento</th>}
                <th scope="col" className={lists.unit}>
                  Identificador
                </th>
                <th scope="col">Corretor</th>
                <th scope="col">Atendente</th>
                <th scope="col">Status</th>
                <th scope="col">Parecer</th>
              </tr>
            </thead>
            <tbody>
              {list.contracts.map((item) => (
                <tr key={item.source_code}>
                  <td className={lists.unit}>{item.source_code}</td>
                  {showCity && <td>{item.city ?? "–"}</td>}
                  {showDevelopment && <td>{item.development}</td>}
                  <td className={lists.unit}>
                    {item.block !== null
                      ? `QD ${item.block} LT ${item.lot}`
                      : item.identifier}
                  </td>
                  <td>{item.broker ?? "–"}</td>
                  <td>{item.reviewer ?? "–"}</td>
                  <td>{contractStatus.find(item.status).label}</td>
                  <td>
                    <OpinionCell item={item} />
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

// The opinion of one contract and the reasons for it, in words; the time the registration was read is
// in the tooltip
function OpinionCell({ item }) {
  const title = item.audited_at
    ? `Cadastro auditado em ${formatMoment(item.audited_at)}`
    : undefined;

  return (
    <div title={title}>
      {reviewRules.findVerdict(item.verdict).label}
      {item.reasons.length > 0 && (
        <ul className={lists.pendencies}>
          {item.reasons.map((reason) => (
            <li key={reviewRules.keyOf(reason)}>
              {reviewRules.describe(reason)}
            </li>
          ))}
        </ul>
      )}
      {item.last_message?.from === "broker" && (
        <div className={lists.muted}>
          {`Corretor respondeu em ${formatMoment(item.last_message.at)}`}
        </div>
      )}
    </div>
  );
}

// "Cidade Alfa · 14 de 386 em andamento podem ser aprovados · leitura de 08/12 às 17h30"
function describe(list) {
  if (!list.latestReading) {
    return "Nenhuma leitura concluída ainda.";
  }

  const ready = list.verdict_counts.approve;

  return [
    list.development ?? list.city ?? "Todas as cidades",
    `${formatInteger(ready)} de ${formatInteger(list.verdict_counts[reviewRules.allVerdicts])} em andamento ${ready === 1 ? "pode ser aprovado" : "podem ser aprovados"}`,
    `leitura de ${formatMoment(list.latestReading.finished_at)}`,
  ].join(" · ");
}

function hrefFor({ city = null, development = null, verdict = null }) {
  const query = new URLSearchParams(
    Object.entries({
      cidade: city,
      empreendimento: development,
      parecer: verdict === reviewRules.defaultVerdict ? null : verdict,
    }).filter(([, value]) => value),
  ).toString();

  return query ? `/bot/parecer?${query}` : "/bot/parecer";
}

function single(value) {
  return (Array.isArray(value) ? value[0] : value) || undefined;
}
