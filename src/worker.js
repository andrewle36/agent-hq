// Cloudflare Worker: thin HTTP layer over the Hub, which lives in one Durable Object (one strongly consistent board).
import { DurableObject } from "cloudflare:workers";
import { Hub, MAX_DEPTH } from "./hub.js";
import { dispatch } from "./dispatch.js";
import { AGENTS } from "./agents.js";

const MAX_BODY = 32 * 1024;
const MAX_TEXT = 4000;

export class HubStore extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.hub = new Hub({ sql: ctx.storage.sql, tx: (fn) => ctx.storage.transactionSync(fn), agents: AGENTS });
  }
  createTask(agent, text) { return this.hub.createTask(agent, text); }
  dispatched(card, result) { return this.hub.dispatched(card, result); }
  callback(token, cb) { return this.hub.callback(token, cb); }
  decide(card, decision, note) { return this.hub.decide(card, decision, note); }
  state(since) { return this.hub.state(since); }
}

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export default {
  async fetch(request, env, ctx) {
    try {
      return await route(request, env, ctx);
    } catch (err) {
      const status = err.status ?? err.code ?? 500;
      if (status >= 500) console.error(err);
      return json({ ok: false, error: status >= 500 ? "server error" : err.message }, typeof status === "number" ? status : 500);
    }
  },
};

async function route(request, env, ctx) {
  const url = new URL(request.url);
  const hub = env.HUB.get(env.HUB.idFromName("main"));
  const key = `${request.method} ${url.pathname}`;

  // Agent → HQ. Authenticated by the single-use reply token, not the admin token, so a runner never holds admin rights.
  if (key === "POST /api/callback") {
    const b = await readJson(request);
    const cb = {
      status: b.status,
      reply: text(b.reply, "reply", 12000),
      note: b.note == null ? null : text(b.note, "note", 300),
      handoff: b.handoff == null ? null : { to: agentId(b.handoff.to, "handoff.to"), task: text(b.handoff.task, "handoff.task") },
    };
    const res = await hub.callback(text(b.reply_token, "reply_token", 200), cb);
    if (!res.ok) return json(res, res.code);
    if (res.dispatch) ctx.waitUntil(start(env, url.origin, hub, res.dispatch));
    return json({ ok: true, handed_off: Boolean(res.dispatch) });
  }

  // Everything else is for the person running the board.
  await requireAdmin(request, env);
  if (key === "POST /api/task") {
    const b = await readJson(request);
    const { card, dispatch: d } = await hub.createTask(agentId(b.agent ?? "router", "agent"), text(b.text, "text"));
    ctx.waitUntil(start(env, url.origin, hub, d));
    return json({ ok: true, card }, 201);
  }
  if (key === "POST /api/decide") {
    const b = await readJson(request);
    const res = await hub.decide(text(b.card, "card", 80), b.decision, b.note == null ? null : text(b.note, "note", 300));
    return json(res, res.ok ? 200 : res.code);
  }
  if (key === "GET /api/state") return json(await hub.state(Number(url.searchParams.get("since")) || 0));
  throw new HttpError(404, "not found");
}

async function start(env, origin, hub, d) {
  const runners = [
    { url: env.RUNNER_URL, token: env.RUNNER_TOKEN },
    { url: env.BACKUP_RUNNER_URL, token: env.BACKUP_RUNNER_TOKEN },
  ].filter((r) => r.url);
  const result = await dispatch(d, runners, { agents: AGENTS, maxDepth: MAX_DEPTH, callbackUrl: `${origin}/api/callback` });
  await hub.dispatched(d.card, result);
}

async function requireAdmin(request, env) {
  const got = (request.headers.get("Authorization") ?? "").replace(/^Bearer /, "");
  if (!env.ADMIN_TOKEN || !(await sameText(got, env.ADMIN_TOKEN))) throw new HttpError(401, "unauthorized");
}

// Constant-time compare: hash both sides first so length and content don't leak through timing.
async function sameText(a, b) {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([a, b].map((s) => crypto.subtle.digest("SHA-256", enc.encode(s))));
  return crypto.subtle.timingSafeEqual(x, y);
}

async function readJson(request) {
  if (!(request.headers.get("Content-Type") ?? "").includes("application/json")) throw new HttpError(415, "send JSON");
  const raw = await request.text();
  if (raw.length > MAX_BODY) throw new HttpError(413, "body too large");
  try { return JSON.parse(raw); } catch { throw new HttpError(400, "bad JSON"); }
}

function text(v, field, max = MAX_TEXT) {
  if (typeof v !== "string" || !v.trim()) throw new HttpError(400, `${field} is required`);
  if (v.length > max) throw new HttpError(400, `${field} is too long (max ${max})`);
  return v.trim();
}

// Checked here, before the Durable Object call, because custom error fields don't survive the RPC boundary.
function agentId(v, field) {
  if (!AGENTS.some((a) => a.id === v)) throw new HttpError(400, `${field} must be one of: ${AGENTS.map((a) => a.id).join(", ")}`);
  return v;
}

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
