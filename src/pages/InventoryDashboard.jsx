import { useState } from "react";
import { useTranslation } from "react-i18next";
import Test6 from "./Test6.jsx";

const INVENTORY = [
  { name: "Gin London Dry", category: "Distillati", stock: 4200, unit: "ml", min: 2500, daily: 620, supplier: "Distribuzione Centro" },
  { name: "Vodka", category: "Distillati", stock: 1800, unit: "ml", min: 2500, daily: 480, supplier: "Distribuzione Centro" },
  { name: "Tonica", category: "Soft drink", stock: 18, unit: "bottiglie", min: 24, daily: 7, supplier: "Bibite & Co." },
  { name: "Lime", category: "Freschi", stock: 32, unit: "pz", min: 20, daily: 9, supplier: "Ortofrutta Rossi" },
  { name: "Caffè", category: "Caffetteria", stock: 3100, unit: "g", min: 1500, daily: 420, supplier: "Torrefazione Uno" },
];

const SECTIONS = [
  { id: "overview", labelKey: "overview" },
  { id: "stock", labelKey: "stockLevels" },
  { id: "consumption", labelKey: "consumption" },
  { id: "needs", labelKey: "needs" },
  { id: "forecast", labelKey: "forecast" },
  { id: "alerts", labelKey: "alerts" },
  { id: "agent", labelKey: "agent" },
];

const DEMO_NOTE = "DATI DIMOSTRATIVI · NON COLLEGATI AL MAGAZZINO REALE";

function Metric({ label, value, detail, tone = "normal" }) {
  return (
    <article className={`inv-metric tone-${tone}`}>
      <span>{label}</span>
      <strong>{value}</strong>
      <small>{detail}</small>
    </article>
  );
}

function InventoryTable({ rows, t, locale }) {
  return (
    <div className="inv-table-wrap">
      <table className="inv-table">
        <thead><tr><th>{t("ingredient")}</th><th>{t("category")}</th><th>{t("stock")}</th><th>{t("threshold")}</th><th>{t("coverageLabel")}</th><th>{t("supplier")}</th></tr></thead>
        <tbody>
          {rows.map((row) => {
            const days = row.daily ? row.stock / row.daily : 0;
            const low = row.stock < row.min;
            return <tr key={row.name}>
              <td><strong>{row.name}</strong></td><td>{row.category}</td>
              <td>{row.stock.toLocaleString(locale)} {row.unit}</td>
              <td>{row.min.toLocaleString(locale)} {row.unit}</td>
              <td><span className={low ? "inv-status danger" : "inv-status good"}>{days.toFixed(1)} {t("days")}</span></td>
              <td>{row.supplier}</td>
            </tr>;
          })}
        </tbody>
      </table>
    </div>
  );
}

export default function InventoryDashboard({ externalToken = null } = {}) {
  const { t: translate, i18n } = useTranslation();
  const t = (key) => translate(`barTest.${key}`);
  const locale = i18n.resolvedLanguage || i18n.language || "en";
  const [section, setSection] = useState("overview");
  const critical = INVENTORY.filter((item) => item.stock < item.min);
  const recommended = INVENTORY.filter((item) => item.stock < item.daily * 4);

  return (
    <div className="inventory-module">
      <header className="inv-heading">
        <div>
          <div className="inv-eyebrow">{t("demo").toUpperCase()}</div>
          <h2>{t("inventory")}</h2>
          <p>{t("inventorySubtitle")}</p>
        </div>
        <span className="inv-demo-pill">{t("demo")}</span>
      </header>

      <div className="inv-demo-warning">ⓘ {t("demoNote")}</div>

      <nav className="inv-nav" aria-label={t("inventoryNavAria")}>
        {SECTIONS.map((item) => (
          <button key={item.id} type="button" className={section === item.id ? "selected" : ""} onClick={() => setSection(item.id)}>
            {item.label}
          </button>
        ))}
      </nav>

      {section === "overview" && <>
        <div className="inv-metrics">
          <Metric label={t("monitored")} value="5" detail={t("catalog")} />
          <Metric label={t("belowThreshold")} value={String(critical.length)} detail={t("attention")} tone={critical.length ? "danger" : "good"} />
          <Metric label={t("reorder")} value={String(recommended.length)} detail={t("coverage")} tone="warning" />
          <Metric label={t("daily")} value="2,1 kg/l" detail={t("estimate")} />
        </div>
        <div className="inv-grid">
          <section className="inv-panel inv-panel-wide">
            <div className="inv-panel-title"><div><span className="inv-kicker">{t("state")}</span><h3>{t("situation")}</h3></div><button onClick={() => setSection("stock")}>{t("openStock")}</button></div>
            <InventoryTable rows={INVENTORY} t={t} locale={locale} />
          </section>
          <section className="inv-panel">
            <span className="inv-kicker">{t("critical")}</span><h3>{t("critical")}</h3>
            {critical.map((item) => <div className="inv-alert-row" key={item.name}><span className="inv-alert-dot"/><div><strong>{item.name}</strong><small>{item.stock.toLocaleString(locale)} {item.unit} · minimo {item.min.toLocaleString(locale)}</small></div></div>)}
            {!critical.length && <p className="inv-muted">{t("none")}</p>}
          </section>
          <section className="inv-panel">
            <span className="inv-kicker">{t("next")}</span><h3>{t("suggested")}</h3>
            {recommended.map((item) => <div className="inv-order-row" key={item.name}><strong>{item.name}</strong><span>+ {Math.max(0, item.min * 2 - item.stock).toLocaleString(locale)} {item.unit}</span></div>)}
            <button className="inv-secondary" onClick={() => setSection("needs")}>{t("review")}</button>
          </section>
        </div>
      </>}

      {section === "stock" && <section className="inv-panel">
        <div className="inv-panel-title"><div><span className="inv-kicker">{t("stockLevels").toUpperCase()}</span><h3>{t("available")}</h3></div></div>
        <p className="inv-muted">{t("linked")}</p>
        <Test6 key="inventory-live" initialTab="inventory" hideTabs hideHeader externalToken={externalToken} />
      </section>}

      {section === "consumption" && <section className="inv-panel">
        <span className="inv-kicker">{t("theoretical")}</span><h3>{t("salesRecipes")}</h3>
        <p className="inv-muted">{t("consumptionText")}</p>
        <div className="inv-placeholder-grid"><div><small>{t("salesSource")}</small><strong>{t("connect")}</strong></div><div><small>{t("bill")}</small><strong>{t("barRecipes")}</strong></div><div><small>{t("period")}</small><strong>{t("dayWeekMonth")}</strong></div></div>
      </section>}

      {section === "needs" && <section className="inv-panel">
        <span className="inv-kicker">{t("planning")}</span><h3>{t("suggested")}</h3>
        <p className="inv-muted">{t("estimateNeed")}</p>
        <div className="inv-need-list">{recommended.map((item) => <div key={item.name}><div><strong>{item.name}</strong><small>Giacenza {item.stock} {item.unit} · soglia {item.min} {item.unit}</small></div><strong>+ {Math.max(0, item.min * 2 - item.stock).toLocaleString("it-IT")} {item.unit}</strong></div>)}</div>
      </section>}

      {section === "forecast" && <section className="inv-panel">
        <span className="inv-kicker">{t("future")}</span><h3>{t("consumptionForecast")}</h3>
        <p className="inv-muted">{t("forecastText")}</p>
        <div className="inv-placeholder-grid"><div><small>{t("horizon")}</small><strong>7 / 14 / 30 giorni</strong></div><div><small>{t("model")}</small><strong>{t("define")}</strong></div><div><small>{t("reliability")}</small><strong>{t("measure")}</strong></div></div>
      </section>}

      {section === "alerts" && <section className="inv-panel">
        <span className="inv-kicker">{t("quality")}</span><h3>{t("deviations")}</h3>
        <p className="inv-muted">{t("qualityText")}</p>
        <div className="inv-empty-state">{t("waiting")}</div>
      </section>}

      {section === "agent" && <section className="inv-panel">
        <span className="inv-kicker">{t("operational")}</span><h3>{t("warehouseAgent")}</h3>
        <p className="inv-muted">{t("agentText")}</p>
        <div className="inv-empty-state">{t("later")}</div>
      </section>}

      <style>{`
        .inventory-module{color:#e5e7eb;padding:4px 0 28px}
        .inv-heading{display:flex;justify-content:space-between;align-items:center;gap:14px;flex-wrap:wrap;margin:4px 0 18px}
        .inv-eyebrow,.inv-kicker{font-size:10px;letter-spacing:.14em;font-weight:800;color:#6ee7b7}
        .inv-heading h2{font-size:26px;margin:5px 0}.inv-heading p{margin:0;color:#9ca3af;font-size:13px}
        .inv-demo-pill{font-size:11px;color:#fcd34d;border:1px solid #854d0e;border-radius:999px;padding:7px 10px}
        .inv-demo-warning{padding:10px 12px;border:1px solid #854d0e;background:rgba(120,75,10,.16);border-radius:9px;color:#fcd34d;font-size:11px;margin-bottom:14px}
        .inv-nav{display:flex;gap:7px;flex-wrap:wrap;margin-bottom:16px}
        .inv-nav button,.inv-panel-title button,.inv-secondary{border:1px solid #354052;border-radius:8px;background:rgba(17,23,34,.9);color:#cbd5e1;padding:9px 12px;font-size:12px;cursor:pointer}
        .inv-nav button.selected{border-color:#10b981;background:rgba(16,185,129,.16);color:#6ee7b7}
        .inv-metrics{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;margin-bottom:14px}
        .inv-metric,.inv-panel{background:rgba(13,19,29,.94);border:1px solid #2b3545;border-radius:12px;padding:15px;min-width:0}
        .inv-metric{display:flex;flex-direction:column;gap:8px}.inv-metric span,.inv-metric small{font-size:11px;color:#9ca3af}.inv-metric strong{font-size:25px;font-variant-numeric:tabular-nums}
        .tone-danger strong{color:#fca5a5}.tone-warning strong{color:#fcd34d}.tone-good strong{color:#6ee7b7}
        .inv-grid{display:grid;grid-template-columns:1.6fr 1fr;gap:12px}.inv-panel-wide{grid-column:1/-1}
        .inv-panel h3{font-size:16px;margin:5px 0 13px}.inv-panel-title{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:12px}.inv-panel-title h3{margin:4px 0 0}
        .inv-table-wrap{overflow:auto}.inv-table{width:100%;border-collapse:collapse;font-size:12px}.inv-table th,.inv-table td{text-align:left;padding:10px 9px;border-bottom:1px solid #293241;white-space:nowrap}.inv-table th{color:#9ca3af;font-size:10px;text-transform:uppercase;letter-spacing:.06em}
        .inv-status{font-size:10px;border-radius:999px;padding:4px 7px}.inv-status.danger{background:#451a1a;color:#fca5a5}.inv-status.good{background:#123b2e;color:#6ee7b7}
        .inv-alert-row,.inv-order-row{display:flex;align-items:center;gap:10px;padding:10px 0;border-bottom:1px solid #293241}.inv-alert-row div{display:flex;flex-direction:column;gap:3px}.inv-alert-row strong,.inv-order-row strong{font-size:12px}.inv-alert-row small{font-size:10px;color:#9ca3af}.inv-alert-dot{width:8px;height:8px;border-radius:50%;background:#f87171;flex:none}.inv-order-row{justify-content:space-between}.inv-order-row span{font-size:11px;color:#fcd34d}
        .inv-muted{font-size:12px;line-height:1.6;color:#9ca3af}.inv-secondary{margin-top:12px;color:#6ee7b7;border-color:#27634f}
        .inv-placeholder-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;margin-top:18px}.inv-placeholder-grid div{display:flex;flex-direction:column;gap:8px;background:#0b111a;border:1px solid #293241;border-radius:9px;padding:13px}.inv-placeholder-grid small,.inv-need-list small{font-size:10px;color:#9ca3af}.inv-placeholder-grid strong{font-size:12px}
        .inv-need-list>div{display:flex;justify-content:space-between;gap:12px;padding:13px 0;border-bottom:1px solid #293241}.inv-need-list>div>div{display:flex;flex-direction:column;gap:5px}.inv-need-list strong{font-size:12px}.inv-need-list>div>strong{color:#fcd34d;white-space:nowrap}
        .inv-empty-state{margin-top:16px;padding:20px;border:1px dashed #465366;border-radius:10px;color:#9ca3af;font-size:12px;text-align:center;background:rgba(8,13,20,.55)}
        @media(max-width:760px){.inv-metrics{grid-template-columns:repeat(2,minmax(0,1fr))}.inv-grid{grid-template-columns:1fr}.inv-panel-wide{grid-column:auto}}
        @media(max-width:480px){.inv-heading h2{font-size:23px}.inv-metrics{gap:7px}.inv-metric{padding:11px}.inv-metric strong{font-size:21px}.inv-placeholder-grid{grid-template-columns:1fr}.inv-nav{display:grid;grid-template-columns:repeat(2,minmax(0,1fr))}.inv-nav button{padding:9px 5px}}
      `}</style>
    </div>
  );
}
