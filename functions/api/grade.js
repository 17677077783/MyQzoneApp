// Cloudflare Pages Function: /api/grade AI打分近线路
// 客户端 -> Cloudflare边缘 -> 智谱(国内)，不再绕新加坡Supabase。
// 密钥只放Pages环境变量 ZHIPU_API_KEY / BAILU_API_KEY / ARK_API_KEY，不进仓库不进软件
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
const MODEL = { zhipu: "glm-4.7-flash", bailu: "bailu-2.8-nvfp8", doubao: "doubao-seed-evolving" };
// 白鹿可选模型（测速/切换用）：请求带 model 时只认白名单。
// 2026-12-18 实测单问：nvfp8 2.7s 最快（整组3问并行4-5s），2.8 10.1s，
// 2.7-free 14.0s，auto 空返回失败，2.8-lite 503，2.8-free 模型不存在。故默认 nvfp8，失败切 2.8。
const BAILU_MODELS = ["bailu-auto", "bailu-2.7-free", "bailu-2.8", "bailu-2.8-free", "bailu-2.8-lite", "bailu-2.8-nvfp8"];
const pickBailuModel = (m) => BAILU_MODELS.includes(m) ? m : MODEL.bailu;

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
    `${i + 1}.(${Number(s.points) || 0}分)${clean(s.q, 240)}\n参考:${clean(s.reference, 300)}\n得分点:${(Array.isArray(s.rubric) ? s.rubric.slice(0, 6) : []).map((x) => clean(x, 60)).join("；")}\n学生:${clean(s.answer, 800) || "(没写)"}${s.sketch ? "(附草图)" : ""}`
  ).join("\n");
  const prompt =
    `广西单招综合探究阅卷。按得分点打分，意思对即给分，不要求原文；没写写错0分；0.5倍数不超满分。\n` +
    `题:${clean(item.title, 100)}\n材料:${clean(item.material, 900)}\n${lines}\n` +
    `只输出JSON:{"subs":[{"score":数字,"comment":"点评≤24字"}]}共${subs.length}项顺序一致。`;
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

async function callBailu(key, prompt, sketches, model = MODEL.bailu, maxTokens = 768) {
  const blocks = [{ type: "text", text: prompt }];
  for (const url of sketches.slice(0, 3)) {
    const m = url.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
    if (m) blocks.push({ type: "image", source: { type: "base64", media_type: m[1], data: m[2] } });
  }
  const data = await fetchJSON("https://bailucode.com/openapi/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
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

async function callDoubao(key, prompt, sketches) {   const send = (content) => fetchJSON("https://ark.cn-beijing.volces.com/api/v3/chat/completions", {     method: "POST",     headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },     body: JSON.stringify({       model: MODEL.doubao,       messages: [{ role: "user", content }],       temperature: 0.1,       max_tokens: 800,       thinking: { type: "disabled" },       response_format: { type: "json_object" },     }),   }, 60000);   let data;   try {     data = await send(sketches.length       ? [{ type: "text", text: prompt }, ...sketches.slice(0, 3).map((url) => ({ type: "image_url", image_url: { url } }))]       : prompt);   } catch (e) {     if (!sketches.length) throw e;     data = await send(prompt);   }   const content = data?.choices?.[0]?.message?.content;   if (!content) throw new Error("doubao empty");   return parseJSON(content); }   async function gradeOneBailu(keys, item, model) {
  // 单组（或单个小问）打分；空返回/坏JSON自动重试一次并放大输出预算
  // （bailu-auto 可能把输出预算用在思考上，短 max_tokens 时正文为空）。
  const { subs, prompt, sketches } = buildPrompt(item);
  let lastErr;
  for (const maxTokens of [768, 1536]) {
    try {
      const out = await callBailu(keys.bailu, prompt, sketches, model, maxTokens);
      const arr = Array.isArray(out?.subs) ? out.subs : [];
      if (arr.length !== subs.length) throw new Error("subs mismatch");
      return subs.map((s, i) => ({
        score: clamp(arr[i]?.score, Number(s.points) || 0),
        comment: clean(arr[i]?.comment, 160),
      }));
    } catch (e) { lastErr = e; await new Promise((r) => setTimeout(r, 1500)); }
  }
  throw lastErr || new Error("grade failed");
}

async function gradeItem(keys, item, requested, model = MODEL.bailu) {
  if (requested === "doubao") {     if (!keys.doubao) throw new Error("doubao: key not set");     const { subs, prompt, sketches } = buildPrompt(item);     const out = await callDoubao(keys.doubao, prompt, sketches);     const arr = Array.isArray(out?.subs) ? out.subs : [];     if (arr.length !== subs.length) throw new Error("subs mismatch");     const graded = subs.map((s, i) => ({       score: clamp(arr[i]?.score, Number(s.points) || 0),       comment: clean(arr[i]?.comment, 160),     }));     return { score: graded.reduce((a, x) => a + x.score, 0), subs: graded, provider: "doubao", model: MODEL.doubao, fallback: false };   }   if (requested === "zhipu") {
    // 智谱走服务器旧密钥（Pages 环境变量），不直连、不进软件。
    if (!keys.zhipu) throw new Error("zhipu: key not set");
    const { subs, prompt, sketches } = buildPrompt(item);
    const out = await callGLM(keys.zhipu, prompt, sketches);
    const arr = Array.isArray(out?.subs) ? out.subs : [];
    if (arr.length !== subs.length) throw new Error("subs mismatch");
    const graded = subs.map((x, i) => ({
      score: clamp(arr[i]?.score, Number(x.points) || 0),
      comment: clean(arr[i]?.comment, 160),
    }));
    return { score: graded.reduce((a, x) => a + x.score, 0), subs: graded, provider: "zhipu", model: MODEL.zhipu, fallback: false };
  }
  if (!keys.bailu) throw new Error("bailu: key not set");
  const subs = Array.isArray(item?.subs) ? item.subs.slice(0, 8) : [];
  if (!subs.length) throw new Error("no subs");
  const hasSketch = subs.some((s) => String(s?.sketch || "").startsWith("data:image/"));
  try {
    return await gradeItemModel(keys, item, subs, hasSketch, model);
  } catch (e) {
    if (model === "bailu-2.8") throw e;
    const r = await gradeItemModel(keys, item, subs, hasSketch, "bailu-2.8");
    return { ...r, fallback: true };
  }
}
async function gradeItemModel(keys, item, subs, hasSketch, model) {
  let graded;
  if (subs.length > 1 && !hasSketch) {
    // 小问并行：每小问一个短提示请求，总耗时≈最慢一问而非整组长输出。
    // 并发上限2，避免白鹿并发过高返回空/断连（实测3并发易空）。
    graded = new Array(subs.length);
    let next = 0;
    async function worker() {
      while (next < subs.length) {
        const i = next++;
        const one = await gradeOneBailu(keys, { title: item.title, material: item.material, subs: [subs[i]] }, model);
        graded[i] = one[0];
      }
    }
    await Promise.all([worker(), (async () => { await new Promise((r) => setTimeout(r, 800)); await worker(); })()]);
  } else {
    graded = await gradeOneBailu(keys, item, model);
  }
  return {
    score: graded.reduce((a, x) => a + x.score, 0),
    subs: graded, provider: "bailu", model, fallback: false,
  };
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
  const keys = { zhipu: String(env.ZHIPU_API_KEY || "").trim(), bailu: String(env.BAILU_API_KEY || "").trim(), doubao: String(env.ARK_API_KEY || env.DOUBAO_API_KEY || "").trim() };
  try {
    const body = await request.json();
    const requested = body?.provider === "zhipu" ? "zhipu" : body?.provider === "doubao" ? "doubao" : "bailu";
    const bailuModel = pickBailuModel(body?.model);
    if (body?.ping) {
      const provider = requested;
      return json({ ok: true, pong: true, provider, model: provider === "zhipu" ? MODEL.zhipu : provider === "doubao" ? MODEL.doubao : bailuModel, configured: !!keys[provider], via: "cloudflare" });
    }
    if (!keys.zhipu && !keys.bailu && !keys.doubao) return json({ error: "no api key set" }, 500);
    const items = Array.isArray(body?.items) ? body.items.slice(0, 8) : [];
    if (!items.length) return json({ error: "no items" }, 400);
    const grades = new Array(items.length);
    let next = 0;
    async function worker() {
      while (next < items.length) {
        const i = next++;
        grades[i] = await gradeItem(keys, items[i], requested, bailuModel);
      }
    }
    await Promise.all([worker(), worker()]);
    const providers = [...new Set(grades.map((g) => g.provider))];
    const provider = providers.length === 1 ? providers[0] : grades[0].provider;
    return json({
      grades, provider, model: requested === "zhipu" ? MODEL.zhipu : requested === "doubao" ? MODEL.doubao : bailuModel,
      fallback: grades.some((g) => g.fallback) || providers.length > 1,
      via: "cloudflare",
    });
  } catch (e) {
    return json({ error: "grade failed", detail: String(e?.message || e).slice(0, 200) }, 502);
  }
}
// 豆包密钥轮换复查部署
// 豆包密钥轮换复查部署2
