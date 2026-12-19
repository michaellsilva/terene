import Picker from "#components/picker.js";
import styles from "../styles/place-pickers.module.css";

// The city and the development of a page, on the right of its title. Choosing a city leaves only its
// developments. data: { cities, city, developments, development }, each place a { name, total };
// hrefFor({ city, development }) builds each link, with the other filters of the page.
export default function PlacePickers({ data, hrefFor }) {
  const { cities, city = null, developments = [], development = null } = data;

  if (cities.length < 2 && developments.length < 2) {
    return null;
  }

  return (
    <div className={styles.places}>
      {cities.length > 1 && (
        <Picker
          label="Cidade"
          short="Cidades"
          className={styles.city}
          items={[
            {
              key: "all",
              label: "Todas as cidades",
              count: sumTotals(cities),
              href: hrefFor({}),
              current: city === null,
            },
            ...cities.map(({ name, total }) => ({
              key: `city ${name}`,
              label: name,
              count: total,
              href: hrefFor({ city: name }),
              current: city === name,
            })),
          ]}
        />
      )}
      {developments.length > 1 && (
        <Picker
          label="Empreendimento"
          short="Empreendimentos"
          className={styles.development}
          items={[
            {
              key: "all",
              label: "Todos os empreendimentos",
              count: sumTotals(developments),
              href: hrefFor({ city }),
              current: development === null,
            },
            ...developments.map(({ name, total }) => ({
              key: `development ${name}`,
              label: name,
              count: total,
              href: hrefFor({ city, development: name }),
              current: development === name,
            })),
          ]}
        />
      )}
    </div>
  );
}

function sumTotals(items) {
  return items.reduce((sum, item) => sum + item.total, 0);
}
