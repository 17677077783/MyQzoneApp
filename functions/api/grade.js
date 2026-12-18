// Cloudflare Pages Function: /api/grade AI打分近线路
// 客户端 -> Cloudflare边缘 -> 智谱(国内)，不再绕新加坡Supabase。
// 密钥只放Pages环境变量 ZHIPU_API_KEY / BAILU_API_KEY，不进仓库不进软件。
// 契约与Supabase grade-answer一致：{ping,provider} / {provider,items:[...]}
// 返回 {grades,provider,model,fallback}。没配密钥时ping configured:false，客户端自动走旧线路。
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Max-Age": "86400",
};
const json = (o, s = 200) =>
  new Response(JSON.stringify(o), { status: s, headers: { "Content-Type": "application/json", ...CORS } });
const MODEL = { zhipu: "glm-4.7-flash", bailu: "bailu-auto" };

const clean = (v, max) =>
  String(v ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim().slice(0, max);
const clamp = (v, pts) => {
  const n = Number(v);
  return isFinite(n) ? Math.max(0, Math.min(pts, Math.round(n * 2) / 2)) : 0;
};
function parseJSON(text) {
  const t = String(text || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try { return JSON.parse(t); } catch {}
  const a = t.indexOf("{"), b = t.lastIndexOf("}");
  if (a >= 0 && b > a) return JSON.parse(t.slice(a, b + 1));
  throw new Error("bad json");
}
async function fetchJSON(url, init, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { ...init, signal: ctrl.signal });
    const data = await r.json().catch(() => null);
    if (!r.ok) throw new Error(`http ${r.status} ${data?.error?.code || data?.error?.type || ""} ${clean(data?.error?.message, 120)}`.trim());
    return data;
  } finally { clearTimeout(timer); }
}

function buildPrompt(item) {
  const subs = Array.isArray(item?.subs) ? item.subs.slice(0, 8) : [];
  if (!subs.length) throw new Error("no subs");
  const lines = subs.map((s, i) =>
    `${i + 1}.(${Number(s.points) || 0}分)${clean(s.q, 400)}\n参考:${clean(s.reference, 600)}\n得分点:${(Array.isArray(s.rubric) ? s.rubric : []).map((x) => clean(x, 100)).join("；")}\n学生:${clean(s.answer, 1200) || "(没写)"}${s.sketch ? "(附草图)" : ""}`
  ).join("\n");
  const prompt =
    `广西单招综合探究阅卷。按得分点打分，意思对即给分，不要求原文；没写写错0分；0.5倍数不超满分。\n` +
    `题:${clean(item.title, 150)}\n材料:${clean(item.material, 1800)}\n${lines}\n` +
    `只输出JSON:{"subs":[{"score":数字,"comment":"一句话点评≤40字"}]}共${subs.length}项顺序一致。`;
  const sketches = subs.map((s) => clean(s.sketch, 2000000)).filter((x) => x.startsWith("data:image/"));
  return { subs, prompt, sketches };
}

async function callGLM(key, prompt, sketches) {
  const send = (content) => fetchJSON("https://open.bigmodel.cn/api/paas/v4/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model: MODEL.zhipu,
      messages: [{ role: "user", content }],
      temperature: 0.1,
      max_tokens: 800,
      thinking: { type: "disabled" },
      response_format: { type: "json_object" },
    }),
  }, 60000);
  let data;
  try {
    data = await send(sketches.length
      ? [{ type: "text", text: prompt }, ...sketches.slice(0, 3).map((url) => ({ type: "image_url", image_url: { url } }))]
      : prompt);
  } catch (e) {
    if (!sketches.length) throw e;
    data = await send(prompt);
  }
  const content = data?.choices?.[0]?.message?.content;
  if (!content) throw new Error("glm empty");
  return parseJSON(content);
}

async function callBailu(key, prompt, sketches) {
  const blocks = [{ type: "text", text: prompt }];
  for (const url of sketches.slice(0, 3)) {
    const m = url.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
    if (m) blocks.push({ type: "image", source: { type: "base64", media_type: m[1], data: m[2] } });
  }
  const data = await fetchJSON("https://bailucode.com/openapi/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model: MODEL.bailu,
      max_tokens: 1024,
      temperature: 0.1,
      messages: [{ role: "user", content: blocks.length > 1
        ? [{ type: "text", text: prompt }, ...sketches.slice(0, 3).map((url) => ({ type: "image_url", image_url: { url } }))]
        : prompt }],
    }),
  }, 120000);
  const text = data?.choices?.[0]?.message?.content ||
    (Array.isArray(data?.content) ? data.content.filter((b) => b?.type === "text").map((b) => b.text || "").join("") : "");
  if (!text) throw new Error("bailu empty");
  return parseJSON(text);
}

async function gradeItem(keys, item, requested) {
  const { subs, prompt, sketches } = buildPrompt(item);
  const order = requested === "bailu" ? ["bailu", "zhipu"]
    : requested === "zhipu" ? ["zhipu", "bailu"]
    : sketches.length ? ["bailu", "zhipu"] : ["zhipu", "bailu"];
  const errs = [];
  for (const provider of order) {
    if (!keys[provider]) { errs.push(`${provider}: key not set`); continue; }
    try {
      const out = provider === "zhipu"
        ? await callGLM(keys.zhipu, prompt, sketches)
        : await callBailu(keys.bailu, prompt, sketches);
      const arr = Array.isArray(out?.subs) ? out.subs : [];
      if (arr.length !== subs.length) throw new Error("subs mismatch");
      const graded = subs.map((s, i) => ({
        score: clamp(arr[i]?.score, Number(s.points) || 0),
        comment: clean(arr[i]?.comment, 160),
      }));
      return {
        score: graded.reduce((a, x) => a + x.score, 0),
        subs: graded, provider, model: MODEL[provider],
        fallback: provider !== order[0],
      };
    } catch (e) { errs.push(`${provider}: ${e?.message || e}`); }
  }
  throw new Error(errs.join("; ") || "grade failed");
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
  const keys = { zhipu: String(env.ZHIPU_API_KEY || "").trim(), bailu: String(env.BAILU_API_KEY || "").trim() };
  try {
    const body = await request.json();
    const requested = body?.provider === "bailu" ? "bailu" : body?.provider === "zhipu" ? "zhipu" : "";
    if (body?.ping) {
      const provider = requested || "zhipu";
      return json({ ok: true, pong: true, provider, model: MODEL[provider], configured: !!keys[provider], via: "cloudflare" });
    }
    if (!keys.zhipu && !keys.bailu) return json({ error: "no api key set" }, 500);
    const items = Array.isArray(body?.items) ? body.items.slice(0, 8) : [];
    if (!items.length) return json({ error: "no items" }, 400);
    const grades = new Array(items.length);
    let next = 0;
    async function worker() {
      while (next < items.length) {
        const i = next++;
        grades[i] = await gradeItem(keys, items[i], requested);
      }
    }
    await Promise.all([worker(), worker(), worker()]);
    const providers = [...new Set(grades.map((g) => g.provider))];
    const provider = providers.length === 1 ? providers[0] : grades[0].provider;
    return json({
      grades, provider, model: MODEL[provider],
      fallback: grades.some((g) => g.fallback) || providers.length > 1,
      via: "cloudflare",
    });
  } catch (e) {
    return json({ error: "grade failed", detail: String(e?.message || e).slice(0, 200) }, 502);
  }
}
