// =====================================================================
// THE AGENT LOOP: what turns a chatbot into an agent.
//
//   1. GOAL       the agent gets a task
//   2. REASON     the AI decides its next action (a tool, or "finish")
//   3. ACT        our code runs that tool, if it's allowed
//   4. OBSERVE    the result goes back to the AI
//   5. EVALUATE   the AI decides: try again, do something else, or finish
//   6. REPEAT     until it finishes or hits the step limit (a guardrail)
//
// Every step is recorded in a "trace" so you can see exactly what happened.
// =====================================================================
import { callLLM } from "../llm.js";
import { TOOLS } from "../tools.js";

export async function runAgent({ env, name, system, task, toolNames, maxSteps, validateFinish, ctx }) {
  const tools = Object.fromEntries(toolNames.map((t) => [t, TOOLS[t]]));
  const fullSystem = `${system}

HOW TO RESPOND: reply with exactly ONE JSON object and nothing else:
{"thought": "one short sentence on what you'll do next and why", "action": "<tool name or finish>", "args": { ... }}
Available actions:
${Object.entries(tools)
  .map(([n, t]) => `- ${n}: ${t.description}`)
  .join("\n")}
- finish: you are done. Put your final output in "args" (format described above).
You have at most ${maxSteps} actions. Use tools to get facts; never guess numbers.`;

  const messages = [{ role: "user", content: task }];
  const trace = [];
  const usage = { input: 0, output: 0, calls: 0 };
  ctx.agent = name;
  const startedAt = Date.now();
  const TIME_BUDGET_MS = 150000; // guardrail: one agent gets at most 2.5 minutes
  console.log(`[${name}] started`);

  for (let step = 1; step <= maxSteps + 1; step++) {
    if (Date.now() - startedAt > TIME_BUDGET_MS) {
      trace.push({ step, type: "error", error: "Time limit reached" });
      return { ok: false, error: `${name} took longer than 2.5 minutes and was stopped.`, trace, usage };
    }
    const lastChance = step > maxSteps;
    if (lastChance) {
      messages.push({ role: "user", content: "You have no actions left. Reply now with action \"finish\" using what you have." });
    }

    // 2. REASON: ask the AI for its next move.
    let reply;
    try {
      reply = await callLLM(env, fullSystem, messages);
    } catch (err) {
      console.log(`[${name}] step ${step}: AI call failed: ${err.message}`);
      trace.push({ step, type: "error", error: `AI call failed: ${err.message}` });
      return { ok: false, error: `AI call failed: ${err.message}`, trace, usage };
    }
    usage.input += reply.usage.input;
    usage.output += reply.usage.output;
    usage.calls += 1;

    const move = parseJson(reply.text);
    console.log(`[${name}] step ${step}: AI replied in ${(reply.ms / 1000).toFixed(1)}s -> ${move?.action || "invalid JSON"}`);
    if (!move || typeof move.action !== "string") {
      trace.push({ step, type: "error", error: "Reply was not valid JSON", raw: reply.text.slice(0, 300) });
      messages.push({ role: "assistant", content: reply.text.slice(0, 2000) });
      messages.push({ role: "user", content: "That was not one valid JSON object. Reply again with ONE JSON object only." });
      continue;
    }
    messages.push({ role: "assistant", content: JSON.stringify(move) });

    // Finished? Check the output has the right shape before accepting it.
    if (move.action === "finish") {
      const check = validateFinish(move.args || {}, ctx);
      if (check.ok) {
        trace.push({ step, type: "finish", thought: move.thought, ms: reply.ms });
        return { ok: true, output: check.value, trace, usage };
      }
      trace.push({ step, type: "rejected", thought: move.thought, error: check.error });
      messages.push({ role: "user", content: `Your finish output was rejected: ${check.error} Fix it and finish again.` });
      continue;
    }

    // 3. ACT: run the tool the AI picked, if it's on this agent's list.
    const tool = tools[move.action];
    const started = Date.now();
    const observation = tool
      ? await tool.run(env, move.args || {}, ctx)
      : { ok: false, error: `Unknown action "${move.action}". Use one of: ${Object.keys(tools).join(", ")}, finish.` };

    console.log(`[${name}] step ${step}: ${move.action} -> ${summarize(observation)}`);
    trace.push({
      step,
      type: "tool",
      thought: move.thought,
      action: move.action,
      args: move.args,
      ok: observation.ok,
      result: summarize(observation),
      ms: Date.now() - started + reply.ms,
    });

    // 4. OBSERVE: hand the result back to the AI for its next decision.
    messages.push({ role: "user", content: `OBSERVATION:\n${JSON.stringify(observation).slice(0, 6000)}` });
  }

  return { ok: false, error: `${name} ran out of steps without a valid answer.`, trace, usage };
}

// Pull the first {...} JSON object out of the AI's reply (it sometimes adds extra text).
export function parseJson(text) {
  const s = String(text || "").replace(/```(?:json)?/gi, "");
  const start = s.indexOf("{");
  if (start < 0) return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) {
      try {
        return JSON.parse(s.slice(start, i + 1));
      } catch {
        return null;
      }
    }
  }
  return null;
}

function summarize(obs) {
  if (!obs.ok) return obs.error;
  if (obs.matches) return `Found: ${obs.matches.join(", ") || "no matches"}`;
  if (obs.query) return `Query ${obs.query}: ${obs.rowCount} row${obs.rowCount === 1 ? "" : "s"}`;
  return "ok";
}
