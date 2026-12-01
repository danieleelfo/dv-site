import { useState } from "react";
import barBackground from "../assets/file_0000000022e481f48dcc21720e309739.png";
import TestBarAI from "./TestBarAI.jsx";
import Test6 from "./Test6.jsx";
import BarAiLegacyAnalysis from "./BarAiLegacyAnalysis.jsx";

const TABS = [
  { id: "current", label: "Attuale" },
  { id: "inventory", label: "Magazzino" },
  { id: "recipes", label: "Ricette" },
  { id: "ingredients", label: "Ingredienti" },
  { id: "business", label: "Business" },
  { id: "analysis", label: "Analisi" },
];

export default function Test() {
  const [active, setActive] = useState("current");

  return (
    <main className="bar-console">
      <header className="bar-console-head">
        <div>
          <div className="bar-console-eyebrow">BAR AI · TEST & OPERATIONS</div>
          <h1>Bar AI Console</h1>
          <p>Chat, analisi e gestione operativa del database.</p>
        </div>
      </header>

      <nav className="bar-console-tabs" aria-label="Sezioni Bar AI">
        {TABS.map((tab) => (
          <button
            key={tab.id}
            type="button"
            className={active === tab.id ? "active" : ""}
            aria-pressed={active === tab.id}
            onClick={() => setActive(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </nav>

      <section className="bar-console-content">
        {active === "current" && <TestBarAI />}
        {active === "inventory" && <Test6 key="inventory" initialTab="inventory" hideTabs hideHeader />}
        {active === "recipes" && <Test6 key="recipes" initialTab="recipes" hideTabs hideHeader />}
        {active === "ingredients" && <Test6 key="ingredients" initialTab="ingredients" hideTabs hideHeader />}
        {active === "business" && <Test6 key="business" initialTab="suppliers" hideHeader allowedTabs={["suppliers", "orders", "orderitems"]} />}
        {active === "analysis" && <BarAiLegacyAnalysis />}
      </section>

      <style>{`
        .bar-console{
          min-height:100vh;
          background-color:#090d14;
          background-image:linear-gradient(rgba(9,13,20,.68),rgba(9,13,20,.84)),url("${barBackground}");
          background-position:center center;
          background-size:cover;
          background-repeat:no-repeat;
          background-attachment:fixed;
          color:#e5e7eb;
          padding:24px 18px 56px
        }
        .bar-console-head,.bar-console-tabs,.bar-console-content{max-width:1240px;margin-left:auto;margin-right:auto}
        .bar-console-head{padding:10px 4px 18px}
        .bar-console-eyebrow{font-size:10px;letter-spacing:.16em;font-weight:800;color:#34d399;margin-bottom:8px}
        .bar-console-head h1{font-size:clamp(25px,4vw,34px);margin:0 0 6px}
        .bar-console-head p{margin:0;color:#9ca3af;font-size:13px}
        .bar-console-tabs{display:flex;gap:8px;flex-wrap:wrap;padding:0 4px 16px}
        .bar-console-tabs button{border:1px solid #354052;border-radius:9px;background:rgba(17,23,34,.88);color:#cbd5e1;padding:10px 15px;font-size:13px;font-weight:650;cursor:pointer}
        .bar-console-tabs button:hover{border-color:#34d399}
        .bar-console-tabs button.active{background:rgba(16,185,129,.2);border-color:#10b981;color:#6ee7b7}
        .bar-console-content{min-width:0}
        .bar-console-content>.bat-page,.bar-console-content>.bau-page{max-width:100%;margin:0 auto;padding-left:0;padding-right:0}
        @media(max-width:600px){
          .bar-console{padding:14px 10px 36px;background-attachment:scroll;background-position:center top}
          .bar-console-tabs{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px}
          .bar-console-tabs button{padding:10px 5px;font-size:12px}
        }
      `}</style>
    </main>
  );
}
