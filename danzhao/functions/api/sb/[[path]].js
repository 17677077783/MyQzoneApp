// Cloudflare Pages Function: proxy /api/sb/* -> Supabase project
// 双链路备用通道：国内直连 supabase.co 卡时走官网域名转发
const UPSTREAM = "https://koxqndylpugndcpoebgr.supabase.co";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD",
  "Access-Control-Allow-Headers": "*",
  "Access-Control-Expose-Headers": "*",
  "Access-Control-Max-Age": "86400",
};

export async function onRequest(context) {
  const { request, params } = context;
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS });
  }
  const pathParts = Array.isArray(params.path) ? params.path : [params.path].filter(Boolean);
  const url = new URL(request.url);
  const target = UPSTREAM + "/" + pathParts.map(encodeURIComponent).join("/") + url.search;

  const headers = new Headers(request.headers);
  headers.delete("host");
  headers.delete("cf-connecting-ip");
  headers.delete("cf-ipcountry");
  headers.delete("cf-ray");
  headers.delete("cf-visitor");
  headers.delete("x-forwarded-for");
  headers.delete("x-forwarded-proto");

  const init = { method: request.method, headers, redirect: "manual" };
  if (request.method !== "GET" && request.method !== "HEAD") {
    init.body = await request.arrayBuffer();
  }

  let resp;
  try {
    resp = await fetch(target, init);
  } catch (e) {
    return new Response(JSON.stringify({ error: "upstream fetch failed" }), {
      status: 502,
      headers: { "Content-Type": "application/json", ...CORS },
    });
  }

  const outHeaders = new Headers(resp.headers);
  for (const [k, v] of Object.entries(CORS)) outHeaders.set(k, v);
  return new Response(resp.body, {
    status: resp.status,
    statusText: resp.statusText,
    headers: outHeaders,
  });
}
