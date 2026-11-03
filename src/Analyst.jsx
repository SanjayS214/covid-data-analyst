// =====================================================================
// "Ask the Analyst": runs the three agents one after another.
// This order is fixed in code (that part is plain automation):
//   Planner -> Checker -> (if it failed: Planner fixes once -> Checker) -> Writer
// What each agent does inside its step is decided by the AI.
// =====================================================================
import { useState } from "react";
import { AgentCard, AgentFlow, ReportView } from "./ReportView.jsx";

const EXAMPLES = [
  "When was India's worst week for new confirmed cases?",
  "Which 5 countries had the most COVID deaths by March 2023?",
  "How did US weekly deaths change during the winter of 2020-21?",
  "Compare total confirmed cases in Germany, France and Italy.",
];

async function callAgent(name, body) {
  const res = await fetch(`/api/agents/${name}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
  if (!res.ok || !data.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { data });
  return data;
}

export default function Analyst() {
  const [question, setQuestion] = useState("");
  const [steps, setSteps] = useState([]); // one entry per agent run
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  async function run(q) {
    const text = (q ?? question).trim();
    if (text.length < 8 || busy) return;
    setQuestion(text);
    setBusy(true);
    setError(null);
    setResult(null);
    setSteps([]);

    const list = [];
    const show = () => setSteps([...list]);
    const usage = { input: 0, output: 0, calls: 0 };
    const t0 = Date.now();

    // Runs one agent and shows its card while it works.
    async function step(agent, endpoint, body, revision) {
      const entry = { agent, revision, status: "running", started: Date.now() };
      list.push(entry);
      show();
      try {
        const data = await callAgent(endpoint, body);
        Object.assign(entry, { status: "done", output: data.output, trace: data.trace, ms: Date.now() - entry.started });
        usage.input += data.usage.input;
        usage.output += data.usage.output;
        usage.calls += data.usage.calls;
        show();
        return data;
      } catch (err) {
        Object.assign(entry, { status: "error", error: err.message, trace: err.data?.trace, ms: Date.now() - entry.started });
        show();
        throw err;
      }
    }

    try {
      // Security: only Agent 1 gets the question. After that the browser just passes the runId;
      // the server keeps the real queries and verdicts, so nobody can fake them.
      let p = await step("Data Planner", "planner", { question: text });
      const runId = p.runId;
      let c = await step("Fact Checker", "checker", { runId });
      let revisions = 0;
      if (c.output.verdict === "fail") {
        revisions = 1;
        p = await step("Data Planner", "planner", { runId, revise: true }, 1);
        c = await step("Fact Checker", "checker", { runId }, 1);
      }
      const w = await step("Report Writer", "writer", { runId });
      setResult({
        question: text,
        planner: p.output,
        checker: c.output,
        writer: w.output,
        queries: w.queries,
        usage,
        revisions,
        durationMs: Date.now() - t0,
        status: w.gate?.status === "published" ? "passed" : w.gate?.status,
        statusReason: w.gate?.reason,
      });
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main>
      <section className="card ask">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            run();
          }}
        >
          <label htmlFor="q" className="ask-label">
            What do you want to know?
          </label>
          <div className="ask-row">
            <input
              id="q"
              value={question}
              maxLength={300}
              placeholder="e.g. Which month in 2021 had the most COVID deaths worldwide?"
              onChange={(e) => setQuestion(e.target.value)}
              disabled={busy}
            />
            <button className="primary" disabled={busy || question.trim().length < 8}>
              {busy ? "Working…" : "Ask"}
            </button>
          </div>
        </form>
        <div className="examples">
          {EXAMPLES.map((ex) => (
            <button key={ex} className="chip" disabled={busy} onClick={() => run(ex)}>
              {ex}
            </button>
          ))}
        </div>
      </section>

      {steps.length === 0 && <AgentFlow />}

      {steps.length > 0 && (
        <section className="agents">
          {steps.map((s, i) => (
            <AgentCard key={i} {...s} />
          ))}
          {busy && steps.at(-1)?.status === "done" && <div className="hint">Handing off to the next agent…</div>}
        </section>
      )}

      {error && (
        <div className="error">
          <strong>Stopped:</strong> {error}
        </div>
      )}

      {result && <ReportView {...result} />}
    </main>
  );
}
