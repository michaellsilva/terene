import layout from "../styles/layout.module.css";

// An account sees only the cities an administrator gave it, and a new one starts with none
export default function NoCities() {
  return (
    <div className={layout.empty}>
      <p>
        Sua conta ainda não vê nenhuma cidade. Peça a um administrador do Terene
        para liberar as cidades que você confere.
      </p>
    </div>
  );
}
