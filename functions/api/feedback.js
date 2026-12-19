// Cloudflare Pages Function: /api/feedback 反馈统一入口（2026-12-18 安全修复）
// 背景：旧客户端把管理员个人邮箱拆分明文写在包里直连第三方发信服务，任何人拆包可得邮箱刷信。
// 新链路：客户端只调本接口 -> ①存后台（转调 Supabase ip-stats feedback_submit，client_id 去重、
// 游客/登录都可，登录时服务端验令牌记账号）②服务端转发邮箱（邮箱只存 Pages Secret
// FEEDBACK_TO_EMAIL，永不下发客户端、永不出现在响应里）。
// POST /api/feedback 提交反馈（匿名可，D1 限流每 IP 5 次/10 分钟）
// GET /api/feedback 反馈列表（仅管理员：登录令牌 + ADMIN_USERNAME_HASH 哈希比对）
// 环境变量（Pages Secret）：SB_ANON_KEY（已有）、FEEDBACK_TO_EMAIL、ADMIN_USERNAME_HASH（管理员账号
// SHA-256，与 ip-stats 里 OWNER_HASH 同值）、可选 FEEDBACK_EMAIL_PROVIDER=formsubmit|sendm8|webhook、
// FEEDBACK_WEBHOOK_URL（provider=webhook 时）。邮箱未配置时只存后台不发信，响应 email:"skipped"。
// 客户端改造：删掉包内邮箱与直连发信两条通道，改 POST 本接口（见部署说明）；过渡期重复提交
// 靠 client_id 去重，后台只存一份（邮箱可能重复一封，属可接受过渡现象）。

const SUPABASE_URL = "https://koxqndylpugndcpoebgr.supabase.co";
const CORS = {
"Access-Control-Allow-Origin": "*",
"Access-Control-Allow-Methods": "GET, POST, OPTIONS",
"Access-Control-Allow-Headers": "authorization, content-type",
"Access-Control-Max-Age": "86400",
};
const json = (o, s = 200) =>
new Response(JSON.stringify(o), { status: s, headers: { "Content-Type": "application/json",...CORS}});
const clean = (v, max) =>
String(v?? "").replace(/[<>\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim().slice(0, max);

async function sha256Hex(t) {
const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t));
return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
async function verifyLogin(request, env) {
const token = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
if (!token ||!env.SB_ANON_KEY || token === String(env.SB_ANON_KEY).trim()) return null;
let r;
try {
r = await fetch(SUPABASE_URL + "/auth/v1/user", {
headers: { apikey: env.SB_ANON_KEY, Authorization: "Bearer " + token},
});
} catch { return null;}
if (!r.ok) return null;
const u = await r.json().catch(() => null);
const email = String(u?.email || "");
if (!email.endsWith("@danzhao.local")) return null;
return { username: email.split("@")[0], token};
}
async function rateLimitIp(env, ip) {
if (!env.DB) return true; // 无 DB 时靠 ip-stats 内部按 visitor 限流兜底，不阻断反馈
const win = Math.floor(Date.now() / 600e3); // 10 分钟窗口
await env.DB.prepare("CREATE TABLE IF NOT EXISTS feedback_rate(ip TEXT, win INTEGER, calls INTEGER, PRIMARY KEY(ip,win))").run();
const r = await env.DB.prepare(
"INSERT INTO feedback_rate(ip,win,calls) VALUES(?,?,1) " +
"ON CONFLICT(ip,win) DO UPDATE SET calls=calls+1 WHERE feedback_rate.calls<5 RETURNING calls"
).bind(ip, win).first();
return!!r;
}
// 转调 ip-stats（后台存储与管理员列表的唯一数据源，避免两处数据不一致）
async function callIpStats(env, body, token) {
const headers = { "Content-Type": "application/json", apikey: env.SB_ANON_KEY || ""};
if (token) headers.Authorization = "Bearer " + token;
const r = await fetch(SUPABASE_URL + "/functions/v1/ip-stats", {
method: "POST", headers, body: JSON.stringify(body),
});
const data = await r.json().catch(() => null);
return { status: r.status, data};
}
// 服务端转发邮箱：地址只来自 Secret。失败不影响后台已存记录，响应里只报状态不报地址。
async function forwardEmail(env, item) {
const to = String(env.FEEDBACK_TO_EMAIL || "").trim();
if (!to) return "skipped";
const provider = String(env.FEEDBACK_EMAIL_PROVIDER || "formsubmit").trim();
const subject = `广西单招备考反馈`;
const text = [
`类型：${item.category}`, `内容：${item.content}`,
`联系方式：${item.contact || "未填"}`,
`账号：${item.account || "游客"}`, `平台：${item.platform}`,
`版本：${item.app_version || ""}`, `地区：${item.region || ""}`,
`反馈编号：${item.client_id}`,
].join("\n");
try {
let r;
if (provider === "webhook") {
if (!env.FEEDBACK_WEBHOOK_URL) return "skipped";
r = await fetch(env.FEEDBACK_WEBHOOK_URL, {
method: "POST", headers: { "Content-Type": "application/json"},
body: JSON.stringify({ to, subject, text}),
});
} else if (provider === "sendm8") {
r = await fetch("https://api.sendm8.com/v1/send/" + encodeURIComponent(to), {
method: "POST", headers: { "Content-Type": "application/json"},
body: JSON.stringify({ subject, text}),
});
} else {
// FormSubmit ajax 接口（与旧客户端通道相同，但地址不再进客户端）
r = await fetch("https://formsubmit.co/ajax/" + encodeURIComponent(to), {
method: "POST",
headers: { "Content-Type": "application/json", Accept: "application/json"},
body: JSON.stringify({ _subject: subject, _template: "table", _captcha: "false", message: text}),
});
}
return r.ok? "sent": "failed";
} catch { return "failed";}
}

export async function onRequest(context) {
const { request, env} = context;
if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS});
try {
if (request.method === "GET") {
// 反馈列表：仅管理员。普通登录用户/匿名一律 403，不泄露任何反馈内容。
const user = await verifyLogin(request, env);
if (!user) return json({ error: "unauthorized"}, 401);
const adminHash = String(env.ADMIN_USERNAME_HASH || "").trim().toLowerCase();
if (!adminHash || (await sha256Hex(user.username))!== adminHash)
return json({ error: "只有管理员能看"}, 403);
const { status, data} = await callIpStats(env, { action: "list", username: user.username}, user.token);
if (status!== 200) return json({ error: "读取失败"}, 502);
return json({ ok: true, feedback: data?.feedback || []});
}
if (request.method!== "POST") return json({ error: "method not allowed"}, 405);
const ip = request.headers.get("cf-connecting-ip") || "unknown";
if (!(await rateLimitIp(env, ip))) return json({ error: "提交太频繁了，请等一会儿再试"}, 429);
const body = await request.json().catch(() => null);
if (!body) return json({ error: "bad json"}, 400);
const item = {
client_id: clean(body.client_id, 64),
visitor_id: clean(body.visitor_id, 64),
category: ["问题", "建议", "题目错误", "其他"].includes(body.category)? body.category: "问题",
content: clean(body.content, 1000),
contact: clean(body.contact, 50),
platform: body.platform === "app"? "app": "web",
app_version: clean(body.app_version, 20),
region: clean(body.region, 80),
display_name: clean(body.display_name, 40),
};
if (!/^[A-Za-z0-9_-]{8,64}$/.test(item.client_id)) return json({ error: "反馈编号不对"}, 400);
if (!/^[A-Za-z0-9_-]{16,64}$/.test(item.visitor_id)) return json({ error: "游客标识不对"}, 400);
if (item.content.length < 2) return json({ error: "请先写一下问题"}, 400);
// 登录用户带令牌则记账号（ip-stats 服务端验真，伪造 username 无效）；游客匿名提交。
const user = await verifyLogin(request, env);
const { status, data} = await callIpStats(env, {
action: "feedback_submit",...item,
username: user? user.username: "",
}, user? user.token: "");
if (status === 429) return json({ error: "提交太频繁了，请等一会儿再试"}, 429);
if (status!== 200) return json({ error: "提交失败"}, 502);
const email = data?.duplicate? "duplicate": await forwardEmail(env, {...item, account: user?.username || ""});
return json({ ok: true, duplicate:!!data?.duplicate, email});
} catch {
return json({ error: "服务器错误"}, 500);
}
}
