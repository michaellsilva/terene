import { formatInteger } from "#components/format.js";
import contractStatus from "#models/contract-status.js";
import styles from "../styles/contract-groups.module.css";

// A list of contracts by development, as on the page of contracts: the development, its city while every
// city shows and how many contracts it has (or how many the search found of them), then a row for each
// contract: code, block and lot, broker and attendant, the status and what the page has to say of it
// (detail). select gives each row a box to choose it. On a smaller screen each row turns into a card.
export default function ContractGroups({
  contracts,
  all = contracts,
  searching = false,
  showCity = false,
  showStatus = true,
  detail = null,
  select = null,
}) {
  const groups = groupByDevelopment(contracts);
  const totals = new Map(
    groupByDevelopment(all).map((group) => [group.key, group.contracts.length]),
  );
  const columnCount = 4 + [select, showStatus, detail].filter(Boolean).length;

  return (
    <div className={styles.tableScroll}>
      <table className={styles.table}>
        <thead>
          <tr>
            {select && (
              <th scope="col" className={styles.check}>
                <span className={styles.visuallyHidden}>Selecionar</span>
              </th>
            )}
            <th scope="col">Código</th>
            <th scope="col">Identificador</th>
            <th scope="col">Corretor</th>
            <th scope="col">Atendente</th>
            {showStatus && <th scope="col">Status</th>}
            {detail && <th scope="col">{detail.label}</th>}
          </tr>
        </thead>
        {groups.map((group) => {
          const total = totals.get(group.key) ?? group.contracts.length;

          return (
            <tbody key={group.key}>
              <tr className={styles.group}>
                <th scope="rowgroup" colSpan={columnCount}>
                  <strong>{group.development}</strong>{" "}
                  {showCity && group.city && (
                    <span className={styles.groupCity}>{group.city}</span>
                  )}{" "}
                  <span className={styles.groupCount}>
                    {searching
                      ? `${formatInteger(group.contracts.length)} de ${formatInteger(total)}`
                      : formatInteger(total)}
                    <span className={styles.groupWord}>
                      {total === 1 ? " contrato" : " contratos"}
                    </span>
                  </span>
                </th>
              </tr>
              {group.contracts.map((item) => (
                <tr key={item.source_code} className={styles.contract}>
                  {select && (
                    <td className={styles.check}>
                      <label className={styles.checkLabel}>
                        <input
                          type="checkbox"
                          checked={select.selected.includes(item.source_code)}
                          onChange={() => select.onToggle(item.source_code)}
                          aria-label={`Selecionar ${unitOf(item)}`}
                        />
                      </label>
                    </td>
                  )}
                  {/* The contract's code in the source system, to search for it there */}
                  <td className={styles.code}>{item.source_code}</td>
                  <td className={styles.unit}>{unitOf(item)}</td>
                  <td className={styles.broker}>{item.broker ?? "–"}</td>
                  <td
                    className={
                      item.reviewer
                        ? styles.reviewer
                        : `${styles.reviewer} ${styles.nobody}`
                    }
                  >
                    {item.reviewer ?? "–"}
                  </td>
                  {showStatus && (
                    <td className={styles.status}>
                      <StatusOf id={item.status} />
                    </td>
                  )}
                  {detail && (
                    <td className={styles.detail}>{detail.render(item)}</td>
                  )}
                </tr>
              ))}
            </tbody>
          );
        })}
      </table>
    </div>
  );
}

function StatusOf({ id }) {
  const status = contractStatus.find(id);

  return (
    <span className={styles.state}>
      <span
        className={styles.dot}
        style={{ backgroundColor: status.color }}
        aria-hidden="true"
      />
      {status.label}
    </span>
  );
}

// The list comes by city and development (models/contract.js): one group for each. A development's name
// may repeat in another city, so the city is part of the key.
export function groupByDevelopment(contracts) {
  const groups = new Map();

  for (const item of contracts) {
    const key = JSON.stringify([item.city, item.development]);
    const group = groups.get(key) ?? {
      key,
      city: item.city,
      development: item.development,
      contracts: [],
    };
    group.contracts.push(item);
    groups.set(key, group);
  }

  return [...groups.values()];
}

// "QD 74 LT 2", or the identifier when it does not follow the pattern
export function unitOf(item) {
  return item.block === null
    ? item.identifier
    : `QD ${item.block} LT ${item.lot}`;
}
