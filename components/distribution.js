import { useEffect, useRef, useState } from "react";
import { countOf, formatMoment, formatName } from "#components/format.js";
import distributionRules from "#models/distribution-rules.js";
import styles from "../styles/distribution.module.css";
import layout from "../styles/layout.module.css";

// "Distribuir": the contracts awaiting review of a city handed out among the people who may receive
// them. The person picks who takes part, by name or a whole team at once, among who is online, and sees
// the split before anything changes: the oldest contract first, to whoever has the fewest in review,
// never past the limit. Who is offline shows in the list and cannot be picked.
// Before the split, onRefreshQueue reads the city's review queue again and gives what went wrong, or
// null; then onRefresh reads one of its contracts, which is when the worker reads who may receive it.
export default function DistributeDialog({
  city,
  development,
  onRefreshQueue,
  onRefresh,
  onStarted,
  onCancel,
}) {
  const dialog = useRef(null);
  const [data, setData] = useState(null);
  // What is being read again: "queue", "people" or null
  const [reading, setReading] = useState(null);
  const [queueError, setQueueError] = useState(null);
  const [error, setError] = useState(null);
  const [chosen, setChosen] = useState(() => new Set());
  const [sending, setSending] = useState(false);
  // Only the first render's values are used to load the list
  const first = useRef({
    city,
    development,
    onRefreshQueue,
    onRefresh,
    onStarted,
  });

  useEffect(() => {
    dialog.current?.showModal();
  }, []);

  useEffect(() => {
    const asked = first.current;
    let cancelled = false;
    const load = async () => {
      const query = new URLSearchParams({
        city: asked.city,
        ...(asked.development && { development: asked.development }),
      });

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
      let preview = await load();

      // A distribution of the city still on its way: the page goes on following it
      if (preview?.active) {
        asked.onStarted(preview.active);
        return;
      }

      if (preview && asked.onRefreshQueue) {
        setReading("queue");
        const failure = await asked.onRefreshQueue();

        if (cancelled) {
          return;
        }

        setQueueError(failure);
        preview = await load();
      }

      // Who may receive the contracts is read with one of them, as when its menu opens
      if (preview && preview.contracts.length > 0 && asked.onRefresh) {
        setReading("people");
        await asked.onRefresh(preview.contracts[0]);

        if (!cancelled) {
          await load();
        }
      }

      if (!cancelled) {
        setReading(null);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  const people = data?.attendants?.people ?? [];
  // Only who is online receives, as in the source system's own assignment
  const online = people.filter((person) => person.online);
  const taking = online.filter(({ code }) => chosen.has(code));
  // The oldest come first, and one distribution takes only so many
  const total = Math.min(
    data?.contracts.length ?? 0,
    distributionRules.maxContracts,
  );
  const plan = distributionRules.propose({
    contracts: (data?.contracts ?? []).slice(0, total),
    people: taking,
  });
  const receives = new Map(
    plan.people.map(({ code, receives: count }) => [code, count]),
  );
  const teams = [...new Set(online.flatMap((person) => person.teams))].sort(
    (one, other) => one.localeCompare(other, "pt-BR"),
  );
  const groups = [
    { name: "Todos", members: online },
    ...teams.map((team) => ({
      name: team,
      members: online.filter((person) => person.teams.includes(team)),
    })),
  ];
  // The end of a person's row: what they receive, or why they receive nothing
  const outcomeOf = (person) => {
    if (!person.online) {
      return "offline";
    }

    return chosen.has(person.code)
      ? `recebe ${receives.get(person.code) ?? 0}`
      : "";
  };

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

  async function confirm() {
    setSending(true);
    setError(null);

    try {
      const response = await fetch("/api/v1/contract-distributions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          city,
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
        {`Distribuir os contratos de ${city}`}
      </h2>

      {data && (
        <p>
          {`${countOf(data.contracts.length, "contrato aguardando conferência", "contratos aguardando conferência")}${development ? ` em ${development}` : ""}. O mais antigo vai primeiro, para quem está online e tem menos contratos em conferência, sem passar do limite.${data.contracts.length > total ? ` Só os ${total} mais antigos entram numa distribuição.` : ""}`}
        </p>
      )}

      <p className={styles.state} role="status">
        {describeState({ data, reading, error })}
      </p>

      {queueError && (
        <p className={styles.state}>
          {`A fila não foi atualizada: os contratos são os da última posição. ${queueError.message} ${queueError.action ?? ""}`.trim()}
        </p>
      )}

      {data && people.length > 0 && (
        <>
          <div className={styles.groups} role="group" aria-label="Equipes">
            {(online.length > 0 ? groups : []).map((group) => (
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
              <li key={person.code}>
                <label
                  className={
                    person.online
                      ? styles.person
                      : `${styles.person} ${styles.offline}`
                  }
                >
                  <input
                    type="checkbox"
                    checked={person.online && chosen.has(person.code)}
                    disabled={!person.online}
                    onChange={() => toggle([person.code])}
                  />
                  <span className={styles.name}>{formatName(person.name)}</span>
                  <span className={styles.load}>
                    {`${person.load} em conferência · ${person.limit === null ? "sem limite" : `limite ${person.limit}`}`}
                  </span>
                  <span className={styles.receives}>{outcomeOf(person)}</span>
                </label>
              </li>
            ))}
          </ul>

          <p className={styles.summary} role="status">
            {describePlan({ total, plan, taking, online })}
          </p>
        </>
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
            sending || reading !== null || plan.assignments.length === 0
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

// What the list on the screen is: being read, read at some time, or not there
function describeState({ data, reading, error }) {
  if (error) {
    return `${error.message} ${error.action ?? ""}`.trim();
  }

  if (!data) {
    return "Carregando…";
  }

  if (reading === "queue") {
    return "Atualizando a fila de conferência da cidade…";
  }

  if (reading === "people") {
    return "Lendo de novo quem pode receber os contratos…";
  }

  if (data.contracts.length === 0) {
    return "Não há contrato aguardando conferência para distribuir.";
  }

  return data.attendants
    ? `Quem pode receber, como o sistema de origem listou em ${formatMoment(data.attendants.read_at)}.`
    : "A lista de quem pode receber os contratos ainda não foi lida. Ela só é lida com a escrita no sistema de origem ligada no worker.";
}

// "8 de 10 contratos para 3 pessoas. 2 ficam em Aguardando: ninguém mais tem vaga."
function describePlan({ total, plan, taking, online }) {
  if (online.length === 0) {
    return "Ninguém do grupo de conferência está online agora, e a distribuição só manda contrato para quem está online.";
  }

  if (taking.length === 0) {
    return "Escolha quem vai receber os contratos.";
  }

  const given = plan.assignments.length;

  if (given === 0) {
    return "Ninguém entre os escolhidos tem vaga: todos estão no limite.";
  }

  const split = `${given === total ? countOf(given, "contrato", "contratos") : `${given} de ${countOf(total, "contrato", "contratos")}`} para ${countOf(taking.length, "pessoa", "pessoas")}.`;

  return plan.left.length > 0
    ? `${split} ${countOf(plan.left.length, "fica", "ficam")} em Aguardando: ninguém mais tem vaga.`
    : split;
}

// How a distribution ended, for the notice on the page: who received how many, and what did not go
export function describeDistribution(distribution, { left = [] } = {}) {
  const done = distribution.actions.filter(({ status }) => status === "done");
  const others = distribution.actions.filter(({ status }) => status !== "done");
  const byPerson = new Map();

  for (const { assignee_name: name } of done) {
    byPerson.set(name, (byPerson.get(name) ?? 0) + 1);
  }

  const parts = [];

  if (done.length > 0) {
    parts.push(
      `${countOf(done.length, "contrato direcionado", "contratos direcionados")} em ${distribution.city}: ${[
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

  if (left.length > 0) {
    parts.push(
      `${countOf(left.length, "contrato ficou", "contratos ficaram")} em Aguardando: ninguém tinha vaga.`,
    );
  }

  return {
    tone: others.length > 0 || done.length === 0 ? "warning" : "success",
    text: parts.join(" "),
  };
}
