// =====================================================================
// THE AI "BRAIN"
// One function every agent uses to ask a language model for its next move.
// Default: Snowflake Cortex (AI built into Snowflake, paid from your credits).
// Backup:  Google Gemini (set LLM_PROVIDER = "gemini" and a GEMINI_API_KEY secret).
// =====================================================================
import { runQuery } from "./snowflake.js";
import { spendAiCall } from "./security.js";

/**
 * system   = the agent's job description and rules
 * messages = the conversation so far: [{ role: "user" | "assistant", content }]
 * returns  { text, usage: { input, output }, model, ms }
 */
export async function callLLM(env, system, messages) {
  // Security: every single AI call is counted against the hourly budget (Fred's point 3).
  await spendAiCall(env);
  const provider = (env.LLM_PROVIDER || "cortex").toLowerCase();
  const started = Date.now();
  const result = provider === "gemini" ? await callGemini(env, system, messages) : await callCortex(env, system, messages);
  return { ...result, ms: Date.now() - started };
}

async function callCortex(env, system, messages) {
  const model = env.CORTEX_MODEL || "claude-3-5-sonnet";
  const convo = [{ role: "system", content: system }, ...messages];
  const options = { temperature: 0, max_tokens: 1500 };
  try {
    // Chat form: lets us pass the whole conversation + settings, and returns token usage.
    const r = await runQuery(
      env,
      "SELECT SNOWFLAKE.CORTEX.COMPLETE(?, PARSE_JSON(?)::ARRAY, PARSE_JSON(?)::OBJECT) AS R",
      [model, JSON.stringify(convo), JSON.stringify(options)],
      { timeout: 120 }
    );
    const raw = r.rows[0]?.R;
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    const choice = parsed?.choices?.[0];
    const text = choice?.messages ?? choice?.message?.content ?? (typeof parsed === "string" ? parsed : "");
    return {
      text: String(text),
      usage: { input: parsed?.usage?.prompt_tokens || 0, output: parsed?.usage?.completion_tokens || 0 },
      model,
    };
  } catch (err) {
    // Fallback: the simple form (one big prompt string), in case the chat form isn't supported.
    if (!/argument|type|parse|invalid/i.test(err.message)) throw err;
    const prompt =
      `${system}\n\n` + messages.map((m) => `${m.role === "assistant" ? "ASSISTANT" : "USER"}:\n${m.content}`).join("\n\n") + "\n\nASSISTANT:\n";
    const r = await runQuery(env, "SELECT SNOWFLAKE.CORTEX.COMPLETE(?, ?) AS R", [model, prompt], { timeout: 120 });
    return { text: String(r.rows[0]?.R ?? ""), usage: { input: 0, output: 0 }, model };
  }
}

// Gemini model names change often, so we try a short list in order and use the first that works.
const GEMINI_FALLBACKS = ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-3.8-flash", "gemini-2.5-flash"];
let thinkingSupported = true; // turned off automatically if a model rejects the setting
let workingGeminiModel = null; // remember which one worked

async function callGemini(env, system, messages) {
  if (!env.GEMINI_API_KEY) throw new Error("GEMINI_API_KEY secret is missing.");
  const candidates = [...new Set([workingGeminiModel, env.GEMINI_MODEL, ...GEMINI_FALLBACKS].filter(Boolean))];
  let lastError;
  const retriedServerError = new Set(); // models already retried once after a temporary error
  for (let i = 0; i < candidates.length; i++) {
    const model = candidates[i];
    const t0 = Date.now();
    const generationConfig = { temperature: 0, maxOutputTokens: 4000, responseMimeType: "application/json" };
    // Speed: ask "thinking" models to think only a little (our agents already reason step by step).
    if (thinkingSupported) generationConfig.thinkingConfig = { thinkingLevel: "low" };
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: "POST",
      signal: AbortSignal.timeout(60000), // guardrail: never wait more than 60s for one AI reply
      headers: { "Content-Type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: messages.map((m) => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.content }] })),
        generationConfig,
      }),
    });
    const body = await res.json().catch(() => ({}));
    console.log(`  [gemini] ${model} -> HTTP ${res.status} in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    if (res.status === 400 && thinkingSupported && /think/i.test(body.error?.message || "")) {
      thinkingSupported = false; // this model doesn't accept the setting: retry without it
      i--;
      continue;
    }
    if (res.status === 404 || (res.status === 400 && /model/i.test(body.error?.message || ""))) {
      lastError = `model "${model}" not available`;
      continue; // try the next model name
    }
    if (res.status === 429) throw new Error("Gemini free-tier rate limit reached. Wait a minute and try again.");
    // Google's servers are sometimes briefly overloaded (HTTP 500/502/503/504).
    // Wait a moment and retry the same model once, then fall back to the next model.
    if (res.status >= 500) {
      console.log(`  [gemini] ${model} temporary error: ${body.error?.message || "unknown"}`);
      lastError = `Gemini HTTP ${res.status}`;
      if (!retriedServerError.has(model)) {
        retriedServerError.add(model);
        await new Promise((r) => setTimeout(r, 2000));
        i--;
      }
      continue;
    }
    if (!res.ok) {
      const err = new Error("The AI service returned an error");
      err.detail = `Gemini HTTP ${res.status}: ${body.error?.message || "unknown"}`;
      throw err;
    }
    workingGeminiModel = model;
    const parts = body.candidates?.[0]?.content?.parts || [];
    return {
      text: parts.filter((p) => !p.thought).map((p) => p.text || "").join(""),
      usage: { input: body.usageMetadata?.promptTokenCount || 0, output: body.usageMetadata?.candidatesTokenCount || 0 },
      model,
    };
  }
  if (/HTTP 5\d\d/.test(lastError || "")) {
    const err = new Error("The AI service is busy right now. Please try again in a minute.");
    err.detail = `All Gemini models failed; last: ${lastError}`;
    throw err;
  }
  throw new Error(`No Gemini model worked (${lastError}). Set GEMINI_MODEL in wrangler.jsonc to a model listed in Google AI Studio.`);
}
