import { test } from "node:test";
import assert from "node:assert/strict";
import { dispatch, buildTask } from "../src/dispatch.js";
import { AGENTS } from "../src/agents.js";

const d = { card: "c1", agent: "router", task: "Plan the week", token: "t".repeat(43), depth: 0, from: null };
const opts = { agents: AGENTS, maxDepth: 3, callbackUrl: "https://hq.example/api/callback" };
const fakeFetch = (plan) => {
  const calls = [];
  const f = async (url, init) => {
    calls.push({ url, init });
    const step = plan[calls.length - 1];
    if (step instanceof Error) throw step;
    return { ok: step < 400, status: step };
  };
  return Object.assign(f, { calls });
};

test("primary runner works: no fallback", async () => {
  const f = fakeFetch([202]);
  assert.deepEqual(await dispatch(d, [{ url: "https://a" }, { url: "https://b" }], { ...opts, fetch: f }), { ok: true });
  assert.equal(f.calls.length, 1);
});

test("primary fails: falls back and says why", async () => {
  const f = fakeFetch([503, 202]);
  const r = await dispatch(d, [{ url: "https://a", token: "x" }, { url: "https://b" }], { ...opts, fetch: f });
  assert.deepEqual(r, { ok: true, fellBack: "runner said 503" });
  assert.equal(f.calls[0].init.headers.Authorization, "Bearer x");
  assert.equal(f.calls[1].init.headers.Authorization, undefined);
});

test("every runner down: reports the first error", async () => {
  const f = fakeFetch([new Error("ECONNREFUSED"), 500]);
  const r = await dispatch(d, [{ url: "https://a" }, { url: "https://b" }], { ...opts, fetch: f });
  assert.deepEqual(r, { ok: false, error: "runner unreachable (ECONNREFUSED)" });
});

test("no runner configured", async () => {
  assert.deepEqual(await dispatch(d, [], opts), { ok: false, error: "no runner configured" });
});

test("task payload lists who can take a hand-off, and nobody at max depth", () => {
  const p = buildTask(d, opts);
  assert.equal(p.reply_token, d.token);
  assert.ok(!p.can_hand_off_to.some((a) => a.id === "router"));
  assert.equal(buildTask({ ...d, depth: 3 }, opts).can_hand_off_to.length, 0);
});
