// =====================================================================
// FRONTEND (React): three tabs.
//   Ask the Analyst  - type a question, watch the 3 agents work one by one
//   Weekly Reports   - what the automation produced, plus human review
//   Data Explorer    - the original live chart from Snowflake
// The page never talks to Snowflake or the AI directly. It only calls /api/...
// =====================================================================
import { useEffect, useState } from "react";
import Analyst from "./Analyst.jsx";
import Reports from "./Reports.jsx";
import Explorer from "./Explorer.jsx";

const TABS = [
  { key: "ask", label: "Ask the Analyst" },
  { key: "reports", label: "Weekly Reports" },
  { key: "explorer", label: "Data Explorer" },
];

export default function App() {
  const [tab, setTab] = useState(() => TABS.find((t) => `#${t.key}` === window.location.hash)?.key || "ask");
  useEffect(() => {
    const onHash = () => setTab(TABS.find((t) => `#${t.key}` === window.location.hash)?.key || "ask");
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  return (
    <div className="page">
      <header className="site-head">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            <svg viewBox="0 0 32 32"><path d="M7 21l6-7 5 4 7-9" /></svg>
          </span>
          <p className="eyebrow">AI Club capstone · Snowflake + Cloudflare</p>
        </div>
        <h1>COVID Data Analyst</h1>
        <p className="sub">
          Ask a question in plain English. Three AI agents plan the SQL, fact-check the numbers, and write a short briefing
          from live Snowflake data. A weekly automation publishes a new briefing every Monday.
        </p>
        <ul className="meta">
          <li><span className="meta-dot live" />Live Snowflake data</li>
          <li><span className="meta-dot a1" />3 AI agents</li>
          <li><span className="meta-dot a3" />Weekly automation</li>
          <li><span className="meta-dot" />Read-only, fact-checked</li>
        </ul>
        <nav className="tabs" role="tablist">
          {TABS.map((t) => (
            <a
              key={t.key}
              href={`#${t.key}`}
              role="tab"
              aria-selected={tab === t.key}
              className={tab === t.key ? "active" : ""}
            >
              {t.label}
            </a>
          ))}
        </nav>
      </header>

      {tab === "ask" && <Analyst />}
      {tab === "reports" && <Reports />}
      {tab === "explorer" && <Explorer />}

      <footer>
        Data: Starschema COVID-19 Epidemiological Data (Johns Hopkins CSSE) via Snowflake Marketplace. Data ends March 9, 2023.
        AI answers can be wrong, so check important numbers.
      </footer>
    </div>
  );
}
