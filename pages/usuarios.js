import Head from "next/head";
import { useState } from "react";
import { countOf } from "#components/format.js";
import ForbiddenPage from "#components/forbidden-page.js";
import { Notice } from "#components/notice.js";
import TopBar from "#components/top-bar.js";
import controller from "#infra/controller.js";
import { ServiceError } from "#infra/errors.js";
import authorization from "#models/authorization.js";
import reading from "#models/reading.js";
import user from "#models/user.js";
import styles from "../styles/users.module.css";
import layout from "../styles/layout.module.css";

// Only for administrators ("read:user:others"); changing needs "update:user:permissions"
export const getServerSideProps = controller.guardPage(
  "read:user:others",
  loadProps,
  { accounts: [], cities: [] },
);

async function loadProps(context, viewer) {
  try {
    const [accounts, cities] = await Promise.all([
      user.findAll(),
      reading.findKnownCities(),
    ]);

    return {
      props: {
        accounts: accounts.map((account) => {
          const shown = authorization.filterOutput(
            viewer,
            "read:user:others",
            account,
          );
          return {
            username: shown.username,
            email: shown.email,
            features: shown.features,
            cities: shown.cities,
          };
        }),
        cities,
        databaseError: null,
      },
    };
  } catch (error) {
    if (!(error instanceof ServiceError)) {
      throw error;
    }

    return {
      props: {
        accounts: [],
        cities: [],
        databaseError: { message: error.message, action: error.action },
      },
    };
  }
}

export default function Users({ user: viewer, forbidden, ...props }) {
  if (forbidden) {
    return <ForbiddenPage user={viewer} title="Usuários" />;
  }

  return <UsersContent viewer={viewer} {...props} />;
}

function UsersContent({ viewer, accounts, cities, databaseError }) {
  const canEdit = authorization.can(viewer, "update:user:permissions");
  const pending = accounts.filter(isPendingActivation).length;
  // The cities of the latest reading, and any other one an account still has
  const known = new Set(cities.map((city) => city.code));
  const allCities = [
    ...cities,
    ...[...new Set(accounts.flatMap((account) => account.cities ?? []))]
      .filter((code) => !known.has(code))
      .sort()
      .map((code) => ({ code, name: `Cidade ${code}` })),
  ];

  return (
    <>
      <Head>
        <title>Terene · Usuários</title>
      </Head>
      <TopBar user={viewer} />
      <main className={`${layout.page} ${layout.wide}`}>
        <header className={layout.header}>
          <div>
            <h1 className={layout.title}>Usuários</h1>
            {!databaseError && (
              <p className={layout.position}>
                {pending > 0
                  ? `${countOf(accounts.length, "conta", "contas")} · ${countOf(pending, "esperando ativação", "esperando ativação")}`
                  : countOf(accounts.length, "conta", "contas")}
              </p>
            )}
          </div>
        </header>

        {databaseError && (
          <Notice tone="critical">
            {`${databaseError.message} ${databaseError.action}`}
          </Notice>
        )}

        {!databaseError && (
          <>
            <dl className={styles.help}>
              <div>
                <dt>Cidades</dt>
                <dd>
                  O que a conta vê no resumo e nos contratos. Todas inclui as
                  cidades que entrarem depois.
                </dd>
              </div>
              <div>
                <dt>Pode buscar</dt>
                <dd>
                  Ler agora, Atualizar e Verificar assinaturas, que consultam o
                  sistema de origem de novo. Sem isso, a conta só vê o que já
                  foi lido.
                </dd>
              </div>
              <div>
                <dt>Vê atendentes</dt>
                <dd>
                  O atendente de cada contrato, na lista de contratos e nos
                  relatórios. Conta nova começa sem; administrador sempre vê.
                </dd>
              </div>
            </dl>

            {allCities.length === 0 && (
              <Notice tone="warning">
                As cidades aparecem aqui depois da primeira leitura completa.
                Até lá, só dá para liberar todas.
              </Notice>
            )}

            <section className={styles.list} aria-label="Contas">
              <div className={styles.tableScroll}>
                <table className={styles.table}>
                  <thead>
                    <tr>
                      <th scope="col">Conta</th>
                      <th scope="col">Cidades</th>
                      <th scope="col">Pode buscar</th>
                      <th scope="col">Vê atendentes</th>
                      <th scope="col">
                        <span className={layout.visuallyHidden}>Salvar</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {accounts.map((account) => (
                      <AccountRow
                        key={account.username}
                        account={account}
                        cities={allCities}
                        isSelf={account.username === viewer?.username}
                        canEdit={canEdit}
                      />
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          </>
        )}
      </main>
    </>
  );
}

// One account: its cities, "Pode buscar" and "Vê atendentes" change on the screen, and Salvar shows up
// to send them
function AccountRow({ account, cities, isSelf, canEdit }) {
  const [saved, setSaved] = useState(() => permissionsOf(account));
  const [draft, setDraft] = useState(saved);
  // null, "saving", "saved" or { message, action }
  const [state, setState] = useState(null);
  const changed =
    draft.search !== saved.search ||
    draft.reviewers !== saved.reviewers ||
    !sameCities(draft.cities, saved.cities);
  const disabled = !canEdit || state === "saving";
  const allCodes = cities.map((city) => city.code);

  function change(next) {
    setDraft((previous) => ({ ...previous, ...next }));
    setState(null);
  }

  // Leaving "Todas" keeps the cities known now, so nothing changes until one is unchecked
  function toggleAll(on) {
    change({ cities: on ? null : allCodes });
  }

  function toggleCity(code, on) {
    const current = draft.cities ?? allCodes;
    change({
      cities: on
        ? [...new Set([...current, code])].sort()
        : current.filter((other) => other !== code),
    });
  }

  async function save() {
    setState("saving");

    try {
      const response = await fetch(
        `/api/v1/users/${encodeURIComponent(account.username)}/permissions`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          // An administrator always sees the attendants: nothing to send about it
          body: JSON.stringify(
            authorization.isAdministrator(account)
              ? { cities: draft.cities, search: draft.search }
              : draft,
          ),
        },
      );
      const body = await response.json();

      if (!response.ok) {
        throw body;
      }

      const next = permissionsOf(body);
      setSaved(next);
      setDraft(next);
      setState("saved");
    } catch (error) {
      setState(
        error?.message
          ? { message: error.message, action: error.action ?? "" }
          : {
              message: "O servidor do Terene não respondeu.",
              action: "Tente de novo.",
            },
      );
    }
  }

  return (
    <tr>
      <th scope="row" className={styles.account}>
        <span className={styles.username}>
          {account.username}
          {isSelf && <span className={styles.self}> (você)</span>}
        </span>
        <span className={styles.email}>{account.email}</span>
        <span className={styles.kind}>{describeKind(account)}</span>
      </th>
      <td className={styles.citiesCell}>
        <fieldset className={styles.cities} disabled={disabled}>
          <legend className={layout.visuallyHidden}>
            {`Cidades de ${account.username}`}
          </legend>
          <label className={styles.option}>
            <input
              type="checkbox"
              checked={draft.cities === null}
              onChange={(event) => toggleAll(event.target.checked)}
            />
            Todas
          </label>
          {cities.map((city) => (
            <label key={city.code} className={styles.option}>
              <input
                type="checkbox"
                checked={
                  draft.cities === null || draft.cities.includes(city.code)
                }
                disabled={draft.cities === null}
                onChange={(event) =>
                  toggleCity(city.code, event.target.checked)
                }
              />
              {city.name}
            </label>
          ))}
        </fieldset>
      </td>
      <td className={styles.flagCell}>
        <label className={styles.option}>
          <input
            type="checkbox"
            checked={draft.search}
            disabled={disabled}
            onChange={(event) => change({ search: event.target.checked })}
          />
          <span className={layout.visuallyHidden}>
            {`${account.username} pode buscar`}
          </span>
          <span className={styles.phoneLabel} aria-hidden="true">
            Pode buscar
          </span>
        </label>
      </td>
      <td className={styles.flagCell}>
        <label className={styles.option}>
          <input
            type="checkbox"
            checked={draft.reviewers}
            disabled={disabled || authorization.isAdministrator(account)}
            onChange={(event) => change({ reviewers: event.target.checked })}
          />
          <span className={layout.visuallyHidden}>
            {`${account.username} vê atendentes`}
          </span>
          <span className={styles.phoneLabel} aria-hidden="true">
            Vê atendentes
          </span>
        </label>
      </td>
      <td className={styles.actions}>
        {canEdit && (changed || state === "saving") && (
          <button
            type="button"
            className={layout.secondaryButton}
            onClick={save}
            disabled={!changed || state === "saving"}
          >
            {state === "saving" ? "Salvando…" : "Salvar"}
          </button>
        )}
        <span className={styles.state} role="status">
          {state === "saved" && "Salvo."}
          {state?.message && (
            <span className={styles.error}>
              {`${state.message} ${state.action}`.trim()}
            </span>
          )}
        </span>
      </td>
    </tr>
  );
}

function permissionsOf(account) {
  return {
    cities: account.cities,
    search: authorization.canSearch(account),
    reviewers: authorization.canSeeReviewers(account),
  };
}

function sameCities(first, second) {
  if (first === null || second === null) {
    return first === second;
  }

  return (
    first.length === second.length &&
    first.every((code) => second.includes(code))
  );
}

function isPendingActivation(account) {
  return account.features.includes("read:activation_token");
}

function describeKind(account) {
  if (isPendingActivation(account)) {
    return "Esperando ativação";
  }

  return account.features.includes("update:user:permissions")
    ? "Administrador"
    : "Ativada";
}
