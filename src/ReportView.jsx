// Shared pieces: the "how it works" strip, an agent's step card, and the final report.
import { useEffect, useState } from "react";
import { LineChart, Line, BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Legend } from "recharts";

const ROLE = {
  "Data Planner": { n: 1, does: "Turns the question into SQL, runs it on Snowflake, and fixes its own mistakes." },
  "Fact Checker": { n: 2, does: "Re-checks the numbers with its own queries. Sends the planner back if something's wrong." },
  "Report Writer": { n: 3, does: "Picks the chart, writes the brief and caveats, and flags when a human should review." },
};
const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
const full = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
const SERIES = ["var(--series-1)", "var(--series-2)", "var(--series-3)"];

export function AgentFlow() {
  return (
    <section className="flow" aria-label="How it works">
      {Object.entries(ROLE).map(([name, r], i) => (
        <div className="flow-item" key={name}>
          <div className={`flow-box a${r.n}`}>
            <span className="flow-n">Agent {r.n}</span>
            <strong>{name}</strong>
            <span>{r.does}</span>
          </div>
          {i < 2 && (
            <span className="flow-arrow" aria-hidden="true">
              →
            </span>
          )}
        </div>
      ))}
    </section>
  );
}

export function AgentCard({ agent, revision, status, trace = [], output, error, ms }) {
  const [open, setOpen] = useState(false);
  const r = ROLE[agent];
  const tools = trace.filter((t) => t.type === "tool").length;
  let outcome = "";
  if (status === "done" && agent === "Fact Checker")
    outcome = output.verdict === "pass" ? `✓ Passed · ${Math.round(output.confidence * 100)}% confident` : "✗ Found problems, sent back";
  if (status === "done" && agent === "Data Planner") outcome = "✓ Answer ready";
  if (status === "done" && agent === "Report Writer") outcome = output.needs_human_review ? "⚑ Flagged for human review" : "✓ Brief ready";

  return (
    <article className={`agent-card ${status} a${r.n}`}>
      <div className="agent-head">
        <span className={`agent-badge a${r.n}`}>{r.n}</span>
        <div className="agent-title">
          <strong>
            {agent}
            {revision ? <span className="tag">revision {revision}</span> : null}
          </strong>
          <span>{r.does}</span>
        </div>
        <div className="agent-status">
          {status === "running" && <span className="spinner" aria-label="working" />}
          {status === "running" && <Elapsed />}
          {status === "done" && (
            <span className={agent === "Fact Checker" && output.verdict === "fail" ? "bad" : "good"}>{outcome}</span>
          )}
          {status === "error" && <span className="bad">✗ {error}</span>}
          {ms ? <small>{(ms / 1000).toFixed(1)}s</small> : null}
        </div>
      </div>

      {trace.length > 0 && (
        <>
          <button className="link" onClick={() => setOpen((o) => !o)}>
            {open ? "Hide" : "Show"} its {trace.length} step{trace.length === 1 ? "" : "s"} ({tools} tool call{tools === 1 ? "" : "s"})
          </button>
          {open && (
            <ol className="trace">
              {trace.map((t, i) => (
                <li key={i} className={t.type}>
                  <div className="trace-top">
                    <span className="trace-kind">
                      {t.type === "tool" ? t.action : t.type === "finish" ? "finish" : t.type === "rejected" ? "output rejected" : "error"}
                    </span>
                    {t.thought && <span className="trace-thought">“{t.thought}”</span>}
                  </div>
                  {t.action === "run_sql" && t.args?.sql && <pre>{t.args.sql}</pre>}
                  {t.action === "find_country" && <code>search: {t.args?.search}</code>}
                  {(t.result || t.error) && <div className={`trace-result ${t.ok === false || t.error ? "bad" : ""}`}>→ {t.result || t.error}</div>}
                </li>
              ))}
            </ol>
          )}
        </>
      )}
    </article>
  );
}

export function ReportView({ planner, checker, writer, queries = [], usage, revisions, durationMs, status, statusReason }) {
  const [showSql, setShowSql] = useState(false);
  const chart = writer.chart;
  const q = chart ? queries[chart.query - 1] : null;
  const review = writer.needs_human_review || checker.verdict !== "pass" || checker.confidence < 0.7;

  return (
    <section className="card report">
      {(status === "needs_review" || (!status && review)) && (
        <div className="banner warn">
          ⚑ <strong>Needs human review.</strong> {statusReason || writer.review_reason || "The fact checker wasn't fully confident."}
        </div>
      )}
      {status === "published" && <div className="banner good">✓ Published automatically: {statusReason}</div>}
      {status === "passed" && <div className="banner good">✓ {statusReason}</div>}
      {status === "approved" && <div className="banner good">✓ Approved by a human reviewer</div>}
      {status === "rejected" && <div className="banner bad">✗ Rejected by a human reviewer</div>}

      <p className="eyebrow">Briefing</p>
      <h2 className="headline">{writer.headline}</h2>
      <p className="summary">{writer.summary}</p>

      <div className="numbers">
        {planner.key_numbers.map((k, i) => (
          <div className="number" key={i}>
            <span className="number-v">{k.unit === "percent" ? `${full.format(k.value)}%` : compact.format(k.value)}</span>
            <span className="number-l">{k.label}</span>
            <span className="number-src">
              from query {k.query} · {k.verified ? "✓ matched in the data" : "not auto-checked"}
            </span>
          </div>
        ))}
      </div>

      <ul className="bullets">
        {writer.bullets.map((b, i) => (
          <li key={i}>{b}</li>
        ))}
      </ul>

      {q && <ReportChart chart={chart} query={q} />}

      <div className="two-col">
        <div>
          <h3>Fact check</h3>
          <p className={checker.verdict === "pass" ? "good" : "bad"}>
            {checker.verdict === "pass" ? "✓ Passed" : "✗ Failed"} · {Math.round(checker.confidence * 100)}% confidence
            {revisions ? ` · after ${revisions} revision` : ""}
          </p>
          <ul className="checks">
            {checker.checks.map((c, i) => (
              <li key={i}>
                <span className={c.ok ? "good" : "bad"}>{c.ok ? "✓" : "✗"}</span> <strong>{c.claim}</strong>
                {c.note ? <span className="muted"> {c.note}</span> : null}
              </li>
            ))}
          </ul>
        </div>
        <div>
          <h3>Caveats</h3>
          <ul className="caveats">
            {writer.caveats.map((c, i) => (
              <li key={i}>{c}</li>
            ))}
            {planner.assumptions.map((a, i) => (
              <li key={`a${i}`}>Assumption: {a}</li>
            ))}
          </ul>
        </div>
      </div>

      <div className="report-foot">
        <button className="link" onClick={() => setShowSql((s) => !s)}>
          {showSql ? "Hide" : "Show"} the {queries.length} Snowflake quer{queries.length === 1 ? "y" : "ies"}
        </button>
        {usage && (
          <span className="muted">
            {usage.calls} AI calls · {compact.format(usage.input + usage.output)} tokens
            {durationMs ? ` · ${Math.round(durationMs / 1000)}s` : ""}
          </span>
        )}
      </div>
      {showSql && (
        <ol className="queries">
          {queries.map((x) => (
            <li key={x.number}>
              <div className="muted">
                Query {x.number} · {x.by} · {x.rowCount} rows{x.purpose ? ` · ${x.purpose}` : ""} · Snowflake ID <code>{x.queryId}</code>
              </div>
              <pre>{x.sql}</pre>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

function ReportChart({ chart, query }) {
  const rows = query.rows.map((r) => {
    const o = { [chart.x]: r[chart.x] };
    chart.y.forEach((y) => (o[y] = Number(r[y])));
    return o;
  });
  // Time charts must read left to right, even if the agent's query sorted by size.
  if (chart.type === "line") rows.sort((a, b) => (String(a[chart.x]) < String(b[chart.x]) ? -1 : 1));
  const Chart = chart.type === "line" ? LineChart : BarChart;
  return (
    <figure className="chart">
      <figcaption>{chart.title}</figcaption>
      <div className="plot">
        <ResponsiveContainer width="100%" height="100%">
          <Chart data={rows} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
            <CartesianGrid vertical={false} stroke="var(--grid)" />
            <XAxis dataKey={chart.x} tick={{ fill: "var(--text-muted)", fontSize: 12 }} tickLine={false} axisLine={{ stroke: "var(--grid)" }} minTickGap={24} />
            <YAxis tickFormatter={(v) => compact.format(v)} tick={{ fill: "var(--text-muted)", fontSize: 12 }} axisLine={false} tickLine={false} width={48} />
            <Tooltip
              formatter={(v, n) => [full.format(v), n]}
              contentStyle={{ background: "var(--surface-raised)", border: "1px solid var(--grid)", borderRadius: 8, color: "var(--text)" }}
            />
            {chart.y.length > 1 && <Legend />}
            {chart.y.map((y, i) =>
              chart.type === "line" ? (
                <Line key={y} type="monotone" dataKey={y} stroke={SERIES[i]} strokeWidth={2} dot={false} isAnimationActive={false} />
              ) : (
                <Bar key={y} dataKey={y} fill={SERIES[i]} radius={[4, 4, 0, 0]} isAnimationActive={false} />
              )
            )}
          </Chart>
        </ResponsiveContainer>
      </div>
      <p className="muted small">Chart data: query {query.number} ({query.rowCount} rows), chosen by the Report Writer agent.</p>
    </figure>
  );
}

function Elapsed() {
  const [s, setS] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setS((x) => x + 1), 1000);
    return () => clearInterval(id);
  }, []);
  return <span>Thinking… {s}s</span>;
}
