import { useEffect, useRef, useState } from "react";
import {
  countOf,
  formatMoment,
  formatName,
  listNames,
} from "#components/format.js";
import { placeOf } from "#components/queue-refresh.js";
import distributionRules from "#models/distribution-rules.js";
import styles from "../styles/distribution.module.css";
import layout from "../styles/layout.module.css";

// "Distribuir": the contracts awaiting review of one city, or of every one the account sees, handed out
// among the people who may receive them. The person picks the cities and who takes part, by name or a
// whole team at once, among who is online and reviewing, and sees the split before anything changes: the
// oldest contract first, to whoever has the fewest in review, never past the limit nor back to who already
// had it. Who cannot receive now shows in the list, with why, and cannot be picked.
// cities: the names of the ones to hand out, or null for all of them.
// onRefreshQueue: before the split, reads again the queue, who may receive and what each one has in review
// in every city, and gives what went wrong, or null; refresh is how it goes meanwhile.
// canMark: whether the account may mark who is not reviewing.
export default function DistributeDialog({
  cities,
  development,
  canMark,
  refresh,
  onRefreshQueue,
  onStarted,
  onCancel,
}) {
  const dialog = useRef(null);
  const [data, setData] = useState(null);
  const [reading, setReading] = useState(false);
  const [queueError, setQueueError] = useState(null);
  const [error, setError] = useState(null);
  const [leftOut, setLeftOut] = useState(() => new Set());
  const [chosen, setChosen] = useState(() => new Set());
  // The code of the person being marked
  const [marking, setMarking] = useState(null);
  const [sending, setSending] = useState(false);
  // Only the first render's values are used to load the list
  const first = useRef({ cities, development, onRefreshQueue, onStarted });

  useEffect(() => {
    dialog.current?.showModal();
  }, []);

  useEffect(() => {
    const asked = first.current;
    let cancelled = false;
    const load = async () => {
      const query = new URLSearchParams([
        ...(asked.cities ?? []).map((city) => ["city", city]),
        ...(asked.development ? [["development", asked.development]] : []),
      ]);

      try {
        const response = await fetch(`/api/v1/contract-distributions?${query}`);
        const body = await response.json();

        if (cancelled) {
          return null;
        }

        if (!response.ok) {
          setError(body);
          return null;
        }

        setData(body);
        return body;
      } catch {
        if (!cancelled) {
          setError({ message: "O servidor do Terene não respondeu." });
        }

        return null;
      }
    };

    (async () => {
      const preview = await load();

      // A distribution of the cities still on its way: the page goes on following it
      if (preview?.active) {
        asked.onStarted(preview.active);
        return;
      }

      if (preview && asked.onRefreshQueue) {
        setReading(true);
        const failure = await asked.onRefreshQueue();

        if (cancelled) {
          return;
        }

        setQueueError(failure);
        await load();
      }

      if (!cancelled) {
        setReading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  const taken = (data?.cities ?? []).filter(({ name }) => !leftOut.has(name));
  const takenNames = taken.map(({ name }) => name);
  const several = takenNames.length > 1;
  const contracts = (data?.contracts ?? []).filter(({ city }) =>
    takenNames.includes(city),
  );
  const people = (data?.attendants?.people ?? []).filter((person) =>
    person.cities.some((city) => takenNames.includes(city)),
  );
  // Only who is online and reviewing receives
  const able = people.filter(
    (person) => distributionRules.whyNot(person) === null,
  );
  const taking = able.filter(({ code }) => chosen.has(code));
  // The oldest come first, and one distribution takes only so many
  const total = Math.min(contracts.length, distributionRules.maxContracts);
  const plan = distributionRules.propose({
    contracts: contracts.slice(0, total),
    people: taking,
  });
  const shares = new Map(plan.people.map((share) => [share.code, share]));
  const returned = contracts.filter((item) => item.returned_from !== null);
  const unread = taken.filter((city) => city.attendants_read_at === null);
  const teams = [...new Set(able.flatMap((person) => person.teams))].sort(
    (one, other) => one.localeCompare(other, "pt-BR"),
  );
  const groups = [
    { name: "Todos", members: able },
    ...teams.map((team) => ({
      name: team,
      members: able.filter((person) => person.teams.includes(team)),
    })),
  ];

  function toggle(codes) {
    setChosen((previous) => {
      const next = new Set(previous);
      const all = codes.every((code) => next.has(code));

      for (const code of codes) {
        if (all) {
          next.delete(code);
        } else {
          next.add(code);
        }
      }

      return next;
    });
  }

  function toggleCity(name) {
    setLeftOut((previous) => {
      const next = new Set(previous);

      if (!next.delete(name)) {
        next.add(name);
      }

      return next;
    });
  }

  // Marks the person as not reviewing, or as reviewing again, for every distribution from now on
  async function mark(person) {
    setMarking(person.code);
    setError(null);

    try {
      const response = await fetch(`/api/v1/attendants/${person.code}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reviewing: !person.reviewing }),
      });
      const body = await response.json();

      if (!response.ok) {
        setError(body);
        return;
      }

      setData((previous) => ({
        ...previous,
        attendants: {
          ...previous.attendants,
          people: previous.attendants.people.map((item) =>
            item.code === body.code
              ? { ...item, reviewing: body.reviewing }
              : item,
          ),
        },
      }));
      setChosen(
        (previous) =>
          new Set([...previous].filter((code) => code !== body.code)),
      );
    } catch {
      setError({ message: "O servidor do Terene não respondeu." });
    } finally {
      setMarking(null);
    }
  }

  async function confirm() {
    setSending(true);
    setError(null);

    try {
      const response = await fetch("/api/v1/contract-distributions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          cities: takenNames,
          ...(development && { development }),
          people: taking.map(({ code }) => code),
        }),
      });
      const body = await response.json();

      if (!response.ok) {
        setError(body);
        setSending(false);
        return;
      }

      onStarted(body);
    } catch {
      setError({ message: "O servidor do Terene não respondeu." });
      setSending(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      className={styles.dialog}
      aria-labelledby="distribute-title"
      onCancel={onCancel}
    >
      <h2 id="distribute-title" className={styles.title}>
        {titleOf(cities ?? data?.cities.map(({ name }) => name) ?? [])}
      </h2>

      {data && (
        <p>
          {`${countOf(contracts.length, "contrato aguardando conferência", "contratos aguardando conferência")}${development ? ` em ${development}` : ""}. O mais antigo vai primeiro, para quem está online e tem menos contratos em conferência, sem passar do limite.${contracts.length > total ? ` Só os ${total} mais antigos entram numa distribuição.` : ""}`}
        </p>
      )}

      <p className={styles.state} role="status">
        {describeState({ data, reading, refresh, error })}
      </p>

      {queueError && (
        <p className={styles.state}>
          {`A fila não foi atualizada: os contratos são os da última posição. ${queueError.message} ${queueError.action ?? ""}`.trim()}
        </p>
      )}

      {data?.cities.length > 1 && (
        <div className={styles.cities} role="group" aria-label="Cidades">
          {data.cities.map(({ name, contracts: count }) => (
            <label key={name} className={styles.city}>
              <input
                type="checkbox"
                checked={!leftOut.has(name)}
                onChange={() => toggleCity(name)}
              />
              {`${name} · ${count}`}
            </label>
          ))}
        </div>
      )}

      {data?.attendants && unread.length > 0 && (
        <p className={styles.state}>
          {`A lista de quem pode receber em ${listNames(unread.map(({ name }) => name))} ainda não foi lida: os contratos de lá ficam em Aguardando.`}
        </p>
      )}

      {people.length > 0 && (
        <>
          <div className={styles.groups} role="group" aria-label="Equipes">
            {(able.length > 0 ? groups : []).map((group) => (
              <button
                key={group.name}
                type="button"
                className={styles.group}
                aria-pressed={
                  group.members.length > 0 &&
                  group.members.every(({ code }) => chosen.has(code))
                }
                onClick={() => toggle(group.members.map(({ code }) => code))}
              >
                {`${group.name} · ${group.members.length}`}
              </button>
            ))}
          </div>

          <ul className={styles.people} aria-label="Quem recebe">
            {people.map((person) => (
              <PersonRow
                key={person.code}
                person={person}
                cities={takenNames}
                share={shares.get(person.code)}
                chosen={chosen.has(person.code)}
                onToggle={() => toggle([person.code])}
                onMark={canMark ? () => mark(person) : null}
                marking={marking !== null}
              />
            ))}
          </ul>

          <p className={styles.summary} role="status">
            {describePlan({ total, plan, taking, able })}
          </p>
        </>
      )}

      {returned.length > 0 && (
        <details className={styles.returned} open={returned.length <= 5}>
          <summary>
            {`${countOf(returned.length, "contrato voltou", "contratos voltaram")} para a fila e não ${returned.length === 1 ? "vai" : "vão"} de novo para a mesma pessoa`}
          </summary>
          <ul>
            {returned.map((item) => (
              <li key={item.source_code}>
                {`${item.identifier}${several ? ` · ${item.city}` : ""} · estava com ${formatName(item.returned_from.name)}`}
              </li>
            ))}
          </ul>
        </details>
      )}

      <div className={styles.actions}>
        <button
          type="button"
          className={layout.secondaryButton}
          onClick={onCancel}
        >
          Cancelar
        </button>
        <button
          type="button"
          className={layout.button}
          disabled={
            sending ||
            reading ||
            marking !== null ||
            plan.assignments.length === 0
          }
          onClick={confirm}
        >
          {plan.assignments.length > 0
            ? `Distribuir ${countOf(plan.assignments.length, "contrato", "contratos")}`
            : "Distribuir"}
        </button>
      </div>
    </dialog>
  );
}

// A person of the list: what they have in review, what they receive, or why they receive nothing, and the
// button that marks them as not reviewing
function PersonRow({
  person,
  cities,
  share,
  chosen,
  onToggle,
  onMark,
  marking,
}) {
  const able = distributionRules.whyNot(person) === null;
  const name = formatName(person.name);
  const from = person.cities.filter((city) => cities.includes(city));
  const split = cities.filter((city) => share?.by_city[city]);
  const outcome = !person.reviewing
    ? "não está conferindo"
    : !person.online
      ? "offline"
      : chosen
        ? `recebe ${share?.receives ?? 0}`
        : "";
  const facts = [
    `${person.load} em conferência`,
    person.limit === null ? "sem limite" : `limite ${person.limit}`,
    // Someone who receives only some of the cities being handed out
    ...(from.length < cities.length ? [`só ${listNames(from)}`] : []),
  ];

  return (
    <li>
      <label
        className={able ? styles.person : `${styles.person} ${styles.unable}`}
      >
        <input
          type="checkbox"
          checked={able && chosen}
          disabled={!able}
          onChange={onToggle}
        />
        <span className={styles.name}>{name}</span>
        <span className={styles.load}>{facts.join(" · ")}</span>
        <span className={styles.receives}>{outcome}</span>
        {cities.length > 1 && split.length > 0 && (
          <span className={styles.split}>
            {split
              .map((city) => `${city}\u00a0${share.by_city[city]}`)
              .join(", ")}
          </span>
        )}
      </label>
      {onMark && (
        <button
          type="button"
          className={styles.mark}
          aria-label={
            person.reviewing
              ? `Marcar que ${name} não está conferindo`
              : `Marcar que ${name} voltou a conferir`
          }
          disabled={marking}
          onClick={onMark}
        >
          {person.reviewing
            ? "Marcar que não está conferindo"
            : "Marcar que voltou a conferir"}
        </button>
      )}
    </li>
  );
}

function titleOf(cities) {
  return cities.length === 1
    ? `Distribuir os contratos de ${cities[0]}`
    : cities.length > 1
      ? `Distribuir os contratos de ${cities.length} cidades`
      : "Distribuir os contratos";
}

// What the list on the screen is: being read, read at some time, or not there
function describeState({ data, reading, refresh, error }) {
  if (error) {
    return `${error.message} ${error.action ?? ""}`.trim();
  }

  if (!data) {
    return "Carregando…";
  }

  if (reading) {
    return `Lendo de novo a fila, quem pode receber e quantos contratos cada um tem${placeOf(refresh)}…`;
  }

  if (data.contracts.length === 0) {
    return "Não há contrato aguardando conferência para distribuir.";
  }

  return data.attendants
    ? `Quem pode receber, como o sistema de origem listou em ${formatMoment(data.attendants.read_at)}.`
    : "A lista de quem pode receber os contratos ainda não foi lida. Ela só é lida com a escrita no sistema de origem ligada no worker.";
}

// Why contracts are left awaiting, by the reasons of the split
const WHY_LEFT = {
  [distributionRules.left.noRoom]: {
    now: "ninguém mais tem vaga",
    then: "ninguém tinha vaga",
  },
  [distributionRules.left.returned]: {
    now: "só tem vaga quem já esteve com o contrato",
    then: "só tinha vaga quem já esteve com o contrato",
  },
  [distributionRules.left.nobody]: {
    now: "ninguém entre os escolhidos recebe os contratos da cidade",
    then: "ninguém entre os escolhidos recebe os contratos da cidade",
  },
};

// "2 ficam em Aguardando: ninguém mais tem vaga.", once for each reason. describe(count) gives the
// beginning of the sentence.
function describeLeft(left, tense, describe) {
  return Object.entries(WHY_LEFT)
    .map(([reason, why]) => [
      left.filter((item) => item.reason === reason).length,
      why[tense],
    ])
    .filter(([count]) => count > 0)
    .map(([count, why]) => `${describe(count)} em Aguardando: ${why}.`);
}

// "8 de 10 contratos para 3 pessoas. 2 ficam em Aguardando: ninguém mais tem vaga."
function describePlan({ total, plan, taking, able }) {
  if (able.length === 0) {
    return "Ninguém do grupo de conferência pode receber agora: a distribuição só manda contrato para quem está online e conferindo.";
  }

  if (taking.length === 0) {
    return "Escolha quem vai receber os contratos.";
  }

  const given = plan.assignments.length;
  const left = describeLeft(plan.left, "now", (count) =>
    countOf(count, "fica", "ficam"),
  );

  if (given === 0) {
    return plan.left.every(
      ({ reason }) => reason === distributionRules.left.noRoom,
    )
      ? "Ninguém entre os escolhidos tem vaga: todos estão no limite."
      : left.join(" ");
  }

  return [
    `${given === total ? countOf(given, "contrato", "contratos") : `${given} de ${countOf(total, "contrato", "contratos")}`} para ${countOf(taking.length, "pessoa", "pessoas")}.`,
    ...left,
  ].join(" ");
}

// How a distribution ended, for the notice on the page: who received how many, what did not go, what
// nobody could take ("left", as the request answered) and what came back to the queue since
export function describeDistribution(distribution, { left = [] } = {}) {
  const done = distribution.actions.filter(({ status }) => status === "done");
  const others = distribution.actions.filter(({ status }) => status !== "done");
  const returned = done.filter((action) => action.returned);
  const byPerson = new Map();

  for (const { assignee_name: name } of done) {
    byPerson.set(name, (byPerson.get(name) ?? 0) + 1);
  }

  const parts = [];

  if (done.length > 0) {
    parts.push(
      `${countOf(done.length, "contrato direcionado", "contratos direcionados")} em ${listNames(distribution.cities)}: ${[
        ...byPerson,
      ]
        .map(([name, count]) => `${formatName(name)} ${count}`)
        .join(", ")}.`,
    );
  }

  if (others.length > 0) {
    // The same reason once, with how many contracts it stopped
    const reasons = new Map();

    for (const { error } of others) {
      const reason = error?.message ?? "a ação não terminou.";
      reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
    }

    parts.push(
      `${countOf(others.length, "contrato não foi direcionado", "contratos não foram direcionados")}: ${[
        ...reasons,
      ]
        .map(([reason, count]) =>
          reasons.size > 1 ? `${count} · ${reason}` : reason,
        )
        .join(" ")}`,
    );
  }

  parts.push(
    ...describeLeft(left, "then", (count) =>
      countOf(count, "contrato ficou", "contratos ficaram"),
    ),
  );

  if (returned.length > 0) {
    parts.push(
      `${countOf(returned.length, "contrato já voltou", "contratos já voltaram")} para a fila: ${returned
        .map(
          (action) =>
            `${action.identifier} (estava com ${formatName(action.assignee_name)})`,
        )
        .join(", ")}.`,
    );
  }

  return {
    tone:
      others.length > 0 || returned.length > 0 || done.length === 0
        ? "warning"
        : "success",
    text: parts.join(" "),
  };
}
