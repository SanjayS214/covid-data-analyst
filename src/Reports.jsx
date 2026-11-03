// =====================================================================
// "Weekly Reports": what the AUTOMATION produced.
// Every Monday Cloudflare runs it on a timer. "Run now" starts it by hand.
// Reports the fact checker wasn't sure about wait here for a human.
// =====================================================================
import { useEffect, useState } from "react";
import { AgentCard, ReportView } from "./ReportView.jsx";

const STATUS = {
  published: { label: "Published", cls: "good" },
  approved: { label: "Approved", cls: "good" },
  needs_review: { label: "Needs review", cls: "warn" },
  rejected: { label: "Rejected", cls: "bad" },
  failed: { label: "Failed", cls: "bad" },
};
const when = (iso) => new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

export default function Reports() {
  const [list, setList] = useState(null);
  const [selected, setSelected] = useState(null);
  const [running, setRunning] = useState(false);
  const [passcode, setPasscode] = useState("");
  const [error, setError] = useState(null);

  async function load() {
    const r = await fetch("/api/reports").then((x) => x.json());
    setList(r);
    return r;
  }
  async function open(id) {
    setSelected({ loading: true });
    const r = await fetch(`/api/reports/${id}`).then((x) => x.json());
    setSelected(r);
  }
  useEffect(() => {
    load().then((r) => r.reports?.[0] && open(r.reports[0].id)).catch((e) => setError(e.message));
  }, []);

  async function runNow() {
    setRunning(true);
    setError(null);
    try {
      // Security: running the automation now requires the admin passcode.
      const res = await fetch("/api/automation/run", { method: "POST", headers: { "x-admin-passcode": passcode } });
      const r = await res.json();
      if (!res.ok) throw new Error(r.error || `HTTP ${res.status}`);
      await load();
      setSelected(r);
    } catch (e) {
      setError(e.message);
    } finally {
      setRunning(false);
    }
  }

  return (
    <main>
      <section className="card auto">
        <div>
          <h2>Weekly COVID Briefing (automation)</h2>
          <p className="muted">
            Runs by itself every Monday at 8am Mountain. Fixed steps: <b>trigger</b> → <b>pick this week's question</b> → <b>run the 3 agents</b> →{" "}
            <b>quality gate</b> (publish only if the Fact Checker passed it with at least 70% confidence) → <b>save</b> → <b>announce</b>.
          </p>
        </div>
        <div className="ask-row run-row">
          <input type="password" placeholder="Admin passcode" value={passcode} onChange={(e) => setPasscode(e.target.value)} aria-label="Admin passcode" />
          <button className="primary" onClick={runNow} disabled={running || !passcode}>
            {running ? "Running… (about 1–2 minutes)" : "▶ Run now"}
          </button>
        </div>
      </section>

      {error && <div className="error">{error}</div>}
      {list?.warning && <div className="error">{list.warning}</div>}

      <div className="reports-layout">
        <aside className="card report-list">
          <h3>History</h3>
          {!list && <p className="muted">Loading…</p>}
          {list && list.reports.length === 0 && <p className="muted">No reports yet. Click "Run the automation now".</p>}
          <ul>
            {list?.reports.map((r) => (
              <li key={r.id}>
                <button className={selected?.id === r.id ? "on" : ""} onClick={() => open(r.id)}>
                  <span className={`pill ${STATUS[r.status]?.cls}`}>{STATUS[r.status]?.label || r.status}</span>
                  <strong>{r.headline || r.question}</strong>
                  <span className="muted small">
                    {when(r.createdAt)} · {r.trigger === "schedule" ? "scheduled" : "manual"}
                    {list.latest === r.id ? " · latest" : ""}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </aside>

        <div className="report-detail">
          {selected?.loading && <p className="muted">Loading…</p>}
          {selected?.id && <ReportDetail report={selected} onChange={(r) => (setSelected(r), load())} />}
        </div>
      </div>
    </main>
  );
}

function ReportDetail({ report, onChange }) {
  return (
    <>
      <section className="card">
        <h3>Automation log</h3>
        <p className="muted small">Question: {report.question}</p>
        <ol className="log">
          {report.log.map((l, i) => (
            <li key={i}>
              <strong>{l.step}</strong>
              <span>{l.detail}</span>
            </li>
          ))}
        </ol>
      </section>

      {report.status === "needs_review" && <ReviewBox report={report} onChange={onChange} />}

      {report.ok ? (
        <ReportView {...report} />
      ) : (
        <div className="error">The run stopped: {report.error}</div>
      )}

      {report.steps?.length > 0 && (
        <section className="agents">
          <h3>What each agent did</h3>
          {report.steps.map((s, i) => (
            <AgentCard key={i} agent={s.agent} revision={s.revision} status={s.ok ? "done" : "error"} trace={s.trace} error={s.error} output={s.output} />
          ))}
        </section>
      )}
    </>
  );
}

// The human-in-the-loop step: a person decides whether a held report goes out.
function ReviewBox({ report, onChange }) {
  const [passcode, setPasscode] = useState("");
  const [error, setError] = useState(null);
  async function decide(decision) {
    setError(null);
    const res = await fetch(`/api/reports/${report.id}/review`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ passcode, decision }),
    });
    const r = await res.json();
    if (!res.ok) return setError(r.error);
    onChange(r);
  }
  return (
    <section className="card review">
      <h3>⚑ Human review needed</h3>
      <p className="muted">{report.statusReason} Read the fact check below, then decide.</p>
      <div className="ask-row">
        <input type="password" placeholder="Admin passcode" value={passcode} onChange={(e) => setPasscode(e.target.value)} />
        <button className="primary" onClick={() => decide("approve")} disabled={!passcode}>
          Approve & publish
        </button>
        <button className="ghost" onClick={() => decide("reject")} disabled={!passcode}>
          Reject
        </button>
      </div>
      {error && <p className="bad">{error}</p>}
    </section>
  );
}
