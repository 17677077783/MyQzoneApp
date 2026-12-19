// 服务器 B：Cloudflare Pages Function + D1（独立数据库）
// 路由：
//   GET  /api/sync/health  -> {ok:true,server:"B",db:true/false}
//   POST /api/sync/push    -> 影子同步写入（Bearer 为现有登录令牌，服务端向 A 校验身份）
//   GET  /api/sync/pull    -> 拉取本账号最新快照（Bearer 同上）
// 部署前提：Cloudflare Pages 项目绑定 D1 数据库，绑定名 DB，并执行 d1-schema.sql 建表。
// 影子阶段身份校验借 A（Supabase）；三写两确认阶段换自有账号哈希校验，接口形状不变。
// 【2026-12-18 CAS 修复】快照带 version 版本号：push 带 baseVersion 时做乐观锁，
// 与服务端当前 version 不一致返回 409 {error:"version-conflict", version, hash}，拒绝覆盖
// （双设备并发/旧包回写不再静默盖掉新数据）；成功 version+1 并返回新 version，pull 也返回 version。
// 兼容旧客户端：不带 baseVersion 的 push 仍按旧逻辑接受（但会推进 version）；
// 客户端全量升级后把 Pages 环境变量 SYNC_CAS_STRICT=1 打开，不带 baseVersion 一律 409。
// 前置：先在 D1 执行 sql/d1-sync-cas.sql 给 sync_snapshots 加 version 列。

const SUPABASE = "https://koxqndylpugndcpoebgr.supabase.co";
const MAX_BYTES = 2 * 1024 * 1024;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Max-Age": "86400",
};

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: { "Content-Type": "application/json", ...CORS },
  });
}

// 向 A 校验登录令牌，返回 {username} 或 null。anon key 由 Pages 环境变量 SB_ANON_KEY 提供。
async function verifyUser(request, env) {
  const auth = request.headers.get("Authorization") || "";
  if (!auth.startsWith("Bearer ") || !env.SB_ANON_KEY) return null;
  let r;
  try {
    r = await fetch(SUPABASE + "/auth/v1/user", {
      headers: { apikey: env.SB_ANON_KEY, Authorization: auth },
    });
  } catch (e) {
    return null;
  }
  if (!r.ok) return null;
  const u = await r.json().catch(() => null);
  const email = u && u.email ? String(u.email) : "";
  const username = email.split("@")[0];
  return username ? { username } : null;
}

export async function onRequest(context) {
  const { request, env, params } = context;
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

  const parts = Array.isArray(params.path) ? params.path : [params.path].filter(Boolean);
  const route = parts.join("/");

  if (route === "health") {
    let db = false;
    if (env.DB) {
      try {
        await env.DB.prepare("SELECT 1 AS ok").first();
        db = true;
      } catch (e) { db = false; }
    }
    return json({ ok: true, server: "B", db });
  }

  if (!env.DB) return json({ ok: false, error: "db-not-bound" }, 503);

  const user = await verifyUser(request, env);
  if (!user) return json({ ok: false, error: "unauthorized" }, 401);

  if (route === "push" && request.method === "POST") {
    const text = await request.text();
    if (text.length > MAX_BYTES) return json({ ok: false, error: "too-large" }, 413);
    let body;
    try { body = JSON.parse(text); } catch (e) { return json({ ok: false, error: "bad-json" }, 400); }
    if (!body || typeof body.hash !== "string" || !body.data || typeof body.data !== "object")
      return json({ ok: false, error: "bad-body" }, 400);
    const now = Date.now();
    const strict = String(env.SYNC_CAS_STRICT || "") === "1";
    const hasBase = Number.isInteger(body.baseVersion) && body.baseVersion >= 0;
    if (strict && !hasBase) {
      const cur0 = await env.DB.prepare(
        "SELECT version, hash FROM sync_snapshots WHERE username = ?1").bind(user.username).first();
      return json({ ok: false, error: "version-conflict", version: cur0?.version ?? 0, hash: cur0?.hash ?? null }, 409);
    }
    if (body.eventId) {
      await env.DB.prepare(
        "INSERT OR IGNORE INTO sync_events (id, username, hash, created_at) VALUES (?1, ?2, ?3, ?4)"
      ).bind(String(body.eventId), user.username, body.hash, now).run();
    }
    const ts = Number(body.ts) || now;
    const dataText = JSON.stringify(body.data);
    if (hasBase) {
      // CAS：原子条件更新，version 对不上 changes=0 即冲突，拒绝覆盖
      let res;
      if (body.baseVersion === 0) {
        res = await env.DB.prepare(
          "INSERT INTO sync_snapshots (username, hash, data, updated_at, version) VALUES (?1, ?2, ?3, ?4, 1) " +
          "ON CONFLICT(username) DO NOTHING"
        ).bind(user.username, body.hash, dataText, ts).run();
      } else {
        res = await env.DB.prepare(
          "UPDATE sync_snapshots SET hash=?2, data=?3, updated_at=?4, version=version+1 " +
          "WHERE username=?1 AND version=?5"
        ).bind(user.username, body.hash, dataText, ts, body.baseVersion).run();
      }
      if (!res?.meta?.changes) {
        const cur = await env.DB.prepare(
          "SELECT version, hash, updated_at FROM sync_snapshots WHERE username = ?1").bind(user.username).first();
        return json({ ok: false, error: "version-conflict", version: cur?.version ?? 0, hash: cur?.hash ?? null, updated_at: cur?.updated_at ?? null }, 409);
      }
      return json({ ok: true, server: "B", username: user.username, hash: body.hash, version: body.baseVersion + 1 });
    }
    // 旧客户端兼容路径：旧逻辑（时间戳不倒退）+ 推进 version，新客户端下次 pull 能拿到版本号
    await env.DB.prepare(
      "INSERT INTO sync_snapshots (username, hash, data, updated_at, version) VALUES (?1, ?2, ?3, ?4, 1) " +
      "ON CONFLICT(username) DO UPDATE SET hash=excluded.hash, data=excluded.data, updated_at=excluded.updated_at, version=sync_snapshots.version+1 " +
      "WHERE excluded.updated_at >= sync_snapshots.updated_at"
    ).bind(user.username, body.hash, dataText, ts).run();
    const cur = await env.DB.prepare(
      "SELECT version FROM sync_snapshots WHERE username = ?1").bind(user.username).first();
    return json({ ok: true, server: "B", username: user.username, hash: body.hash, version: cur?.version ?? 1 });
  }

  if (route === "pull" && request.method === "GET") {
    const row = await env.DB.prepare(
      "SELECT hash, data, updated_at, version FROM sync_snapshots WHERE username = ?1"
    ).bind(user.username).first();
    if (!row) return json({ ok: true, server: "B", empty: true, version: 0 });
    let data = null;
    try { data = JSON.parse(row.data); } catch (e) { data = null; }
    return json({ ok: true, server: "B", hash: row.hash, updated_at: row.updated_at, version: row.version ?? 0, data });
  }

  return json({ ok: false, error: "not-found" }, 404);
}
