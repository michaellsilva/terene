import { useState } from "react";
import { flushSync } from "react-dom";
import { formatName } from "#components/format.js";
import layout from "../styles/layout.module.css";
import styles from "../styles/broker-sheets.module.css";

// The widths of the site's columns on a sheet; the report's last column takes the rest
const WIDTHS = {
  code: "9%",
  development: "16%",
  identifier: "13%",
  reviewer: "17%",
};

// Only in the PDF, after the overview: each broker on a sheet of their own, which says the city in a
// band and what report it comes from, so it makes sense printed alone. The heading, repeated on every sheet a broker takes,
// has the broker, facts (what each report counts), the development when they have only one, and a
// count of each kind with its color. The table has the site's columns (Código, Empreendimento when the
// broker has more than one, Identificador, Atendente for who may see the attendants) and then the
// report's own ({ key, label, cell, width, nowrap }). With only, just that broker's sheet.
export default function BrokerSheets({
  city,
  report,
  brokers,
  only = null,
  factsOf,
  tallyOf,
  columns,
  widths = {},
  showReviewer = true,
}) {
  return (
    <section className={styles.sheets} aria-hidden="true">
      {brokers
        .filter((broker) => only === null || broker.name === only.name)
        .map((broker) => (
          <Sheet
            key={broker.name ?? "nobody"}
            city={city}
            report={report}
            broker={broker}
            facts={factsOf(broker)}
            tally={tallyOf(broker).filter(({ count }) => count > 0)}
            columns={columns}
            widths={{ ...WIDTHS, ...widths }}
            showReviewer={showReviewer}
          />
        ))}
    </section>
  );
}

function Sheet({
  city,
  report,
  broker,
  facts,
  tally,
  columns,
  widths,
  showReviewer,
}) {
  const developments = [
    ...new Set(broker.contracts.map((row) => row.development)),
  ];
  const all = [
    {
      key: "code",
      label: "Código",
      cell: (row) => row.source_code,
    },
    developments.length > 1 && {
      key: "development",
      label: "Empreendimento",
      cell: (row) => row.development,
    },
    {
      key: "identifier",
      label: "Identificador",
      className: styles.identifier,
      cell: (row) => row.identifier,
    },
    showReviewer && {
      key: "reviewer",
      label: "Atendente",
      cell: (row) => formatName(row.reviewer) ?? "–",
    },
    ...columns,
  ].filter(Boolean);

  return (
    <div className={styles.sheet}>
      <table className={styles.table}>
        <colgroup>
          {all.map((column, index) => (
            <col
              key={column.key}
              style={
                index < all.length - 1
                  ? { width: column.width ?? widths[column.key] }
                  : undefined
              }
            />
          ))}
        </colgroup>
        <thead>
          <tr>
            <th colSpan={all.length} className={styles.headingCell}>
              <span className={styles.city}>{city}</span>
              <span className={styles.report}>{report}</span>
              <span className={styles.name}>
                {formatName(broker.name) ?? "Sem corretor"}
              </span>
              <span className={styles.facts}>
                {[...facts, developments.length === 1 && developments[0]]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
              {tally.length > 0 && (
                <span className={styles.tally}>
                  {tally.map((item) => (
                    <span key={item.key} className={styles.tallyItem}>
                      <span
                        className={styles.dot}
                        style={{ backgroundColor: item.color }}
                      />
                      {`${item.count} ${item.label.toLocaleLowerCase("pt-BR")}`}
                    </span>
                  ))}
                </span>
              )}
            </th>
          </tr>
          <tr>
            {all.map((column) => (
              <th key={column.key}>{column.label}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {broker.contracts.map((row) => (
            <tr key={row.source_code}>
              {all.map((column) => (
                <td
                  key={column.key}
                  className={column.nowrap ? styles.nowrap : column.className}
                >
                  {column.cell(row)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// "Baixar PDF do corretor": the print dialog with only the broker's sheet, the PDF named after them
// (titleOf). The sheet is on the page and the name on the tab before the dialog opens; once it
// closes, "Baixar PDF" prints every sheet again. The page puts className on its main element.
export function usePrintBroker(titleOf) {
  const [printing, setPrinting] = useState(null);

  function printBroker(broker) {
    window.addEventListener("afterprint", () => setPrinting(null), {
      once: true,
    });
    flushSync(() => setPrinting(broker));
    document.title = titleOf(broker);
    window.print();
  }

  return {
    printing,
    printBroker,
    className: printing ? styles.printingOne : "",
  };
}

export function PrintBrokerButton({ onClick }) {
  return (
    <div className={styles.actions}>
      <button
        type="button"
        className={layout.secondaryButton}
        onClick={onClick}
      >
        Baixar PDF do corretor
      </button>
    </div>
  );
}
