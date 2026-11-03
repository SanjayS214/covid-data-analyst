// =====================================================================
// THE HAND-OFF between agents (fixed order, written in code, not chosen by AI):
//   Planner -> Fact Checker -> (if it failed: Planner fixes it once -> Checker again) -> Writer
// The website runs these one at a time so you can watch each agent;
// the weekly automation calls runPipeline() to do all of it in one go.
// =====================================================================
import { runPlanner, runChecker, runWriter } from "./agents/agents.js";

export const MAX_REVISIONS = 1; // guardrail: the planner gets ONE chance to fix its answer

export function newContext(queries = []) {
  return { queries: Array.isArray(queries) ? queries.slice(0, 30) : [], agent: null };
}

export async function runPipeline(env, question) {
  const started = Date.now();
  const ctx = newContext();
  const usage = { input: 0, output: 0, calls: 0 };
  const add = (u) => {
    usage.input += u.input;
    usage.output += u.output;
    usage.calls += u.calls;
  };
  const steps = [];

  let planner = await runPlanner(env, ctx, { question });
  add(planner.usage);
  steps.push({ agent: "Data Planner", ok: planner.ok, output: planner.output, trace: planner.trace, error: planner.error });
  if (!planner.ok) return fail("Data Planner", planner.error);

  let checker = await runChecker(env, ctx, { question, planner: planner.output });
  add(checker.usage);
  steps.push({ agent: "Fact Checker", ok: checker.ok, output: checker.output, trace: checker.trace, error: checker.error });
  if (!checker.ok) return fail("Fact Checker", checker.error);

  let revisions = 0;
  while (checker.output.verdict === "fail" && revisions < MAX_REVISIONS) {
    revisions++;
    planner = await runPlanner(env, ctx, { question, feedback: checker.output.problems });
    add(planner.usage);
    steps.push({ agent: "Data Planner", revision: revisions, ok: planner.ok, output: planner.output, trace: planner.trace, error: planner.error });
    if (!planner.ok) return fail("Data Planner", planner.error);
    checker = await runChecker(env, ctx, { question, planner: planner.output });
    add(checker.usage);
    steps.push({ agent: "Fact Checker", revision: revisions, ok: checker.ok, output: checker.output, trace: checker.trace, error: checker.error });
    if (!checker.ok) return fail("Fact Checker", checker.error);
  }

  const writer = await runWriter(env, ctx, { question, planner: planner.output, checker: checker.output });
  add(writer.usage);
  steps.push({ agent: "Report Writer", ok: writer.ok, output: writer.output, trace: writer.trace, error: writer.error });
  if (!writer.ok) return fail("Report Writer", writer.error);

  return {
    ok: true,
    question,
    planner: planner.output,
    checker: checker.output,
    writer: writer.output,
    queries: ctx.queries,
    steps,
    revisions,
    usage,
    durationMs: Date.now() - started,
  };

  function fail(agent, error) {
    return { ok: false, question, failedAgent: agent, error, queries: ctx.queries, steps, usage, durationMs: Date.now() - started };
  }
}

// The fixed rule that decides whether a report can go out without a human.
export function qualityGate(result) {
  if (!result.ok) return { status: "failed", reason: `${result.failedAgent}: ${result.error}` };
  if (result.checker.verdict !== "pass") return { status: "needs_review", reason: "Fact Checker did not pass the answer." };
  if (result.checker.confidence < 0.7) return { status: "needs_review", reason: `Fact Checker confidence is only ${result.checker.confidence}.` };
  if (result.writer.needs_human_review) return { status: "needs_review", reason: result.writer.review_reason || "Report Writer asked for a human review." };
  // Code-based checks (not the AI grading itself): every key number must be found in its cited
  // query's real results, and the Fact Checker must have run at least one query of its own.
  const unverified = result.planner.key_numbers.filter((k) => !k.verified);
  if (unverified.length) return { status: "needs_review", reason: `${unverified.length} key number(s) could not be matched to query results by the code.` };
  if (!result.queries.some((q) => q.by === "Fact Checker")) return { status: "needs_review", reason: "The Fact Checker did not run its own query." };
  return { status: "published", reason: "Passed the AI fact check and the code's number check." };
}
