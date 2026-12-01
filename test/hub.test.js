// Run: npm test   (Node 22+, no dependencies: node:test + node:sqlite run the same SQL as production)
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { Hub, MAX_DEPTH, TOKEN_TTL, sha256hex } from "../src/hub.js";
import { AGENTS } from "../src/agents.js";

function makeHub(clock = { t: 1_800_000_000_000 }) {
  const db = new DatabaseSync(":memory:");
  const sql = {
    exec(q, ...b) {
      const st = db.prepare(q);
      const rows = /^\s*(select|pragma)/i.test(q) ? st.all(...b) : (st.run(...b), []);
      return { toArray: () => rows, one: () => rows[0] };
    },
  };
  const tx = (fn) => {
    db.exec("BEGIN");
    try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; }
  };
  return { hub: new Hub({ sql, tx, agents: AGENTS, now: () => clock.t }), db, clock };
}
const col = (hub, card) => Object.entries(hub.state().board).find(([, cs]) => cs.some((c) => c.id === card))?.[0];
const kinds = (hub) => hub.state().events.map((e) => e.kind);

test("a task opens a Running card and a dispatch with a token", async () => {
  const { hub } = makeHub();
  const { card, dispatch } = await hub.createTask("router", "Find three local AI meetups");
  assert.equal(col(hub, card), "running");
  assert.equal(dispatch.depth, 0);
  assert.ok(dispatch.token.length >= 40);
});

test("only the token's hash is stored, never the token itself", async () => {
  const { hub, db } = makeHub();
  const { dispatch } = await hub.createTask("router", "x");
  const rows = db.prepare("SELECT hash FROM replies").all();
  assert.equal(rows[0].hash, await sha256hex(dispatch.token));
  assert.ok(!JSON.stringify(db.prepare("SELECT * FROM replies").all()).includes(dispatch.token));
});

test("a reply token works once", async () => {
  const { hub } = makeHub();
  const { card, dispatch } = await hub.createTask("researcher", "x");
  assert.equal((await hub.callback(dispatch.token, { status: "done", reply: "Found them" })).ok, true);
  assert.equal(col(hub, card), "done");
  const again = await hub.callback(dispatch.token, { status: "done", reply: "Replay" });
  assert.deepEqual([again.ok, again.code], [false, 401]);
});

test("progress updates don't spend the token", async () => {
  const { hub } = makeHub();
  const { dispatch } = await hub.createTask("builder", "x");
  for (let i = 0; i < 3; i++) assert.equal((await hub.callback(dispatch.token, { status: "progress", reply: `step ${i}` })).ok, true);
  assert.equal((await hub.callback(dispatch.token, { status: "done", reply: "shipped" })).ok, true);
});

test("tokens expire after a day", async () => {
  const { hub, clock } = makeHub();
  const { dispatch } = await hub.createTask("writer", "x");
  clock.t += TOKEN_TTL + 1;
  assert.equal((await hub.callback(dispatch.token, { status: "done", reply: "late" })).code, 401);
});

test("a made-up token is refused", async () => {
  const { hub } = makeHub();
  await hub.createTask("writer", "x");
  assert.equal((await hub.callback("not-a-real-token-but-long-enough", { status: "done", reply: "hi" })).code, 401);
});

test("bad status is refused before anything is written", async () => {
  const { hub } = makeHub();
  const { dispatch } = await hub.createTask("writer", "x");
  assert.equal((await hub.callback(dispatch.token, { status: "finished", reply: "?" })).code, 400);
  assert.equal((await hub.callback(dispatch.token, { status: "done", reply: "ok" })).ok, true);
});

test("a hand-off opens a new card one level deeper with its own token", async () => {
  const { hub } = makeHub();
  const { card, dispatch } = await hub.createTask("router", "Write a launch email");
  const r = await hub.callback(dispatch.token, { status: "done", reply: "Sending to writer", handoff: { to: "writer", task: "Draft the email" } });
  assert.equal(r.dispatch.agent, "writer");
  assert.equal(r.dispatch.depth, 1);
  assert.notEqual(r.dispatch.token, dispatch.token);
  const child = hub.state().board.running.find((c) => c.id === r.dispatch.card);
  assert.equal(child.parent, card);
});

test(`hand-offs stop at depth ${MAX_DEPTH}`, async () => {
  const { hub } = makeHub();
  let d = (await hub.createTask("router", "chain")).dispatch;
  const order = ["researcher", "builder", "reviewer", "writer"];
  for (let i = 0; i < MAX_DEPTH; i++) {
    d = (await hub.callback(d.token, { status: "done", reply: "next", handoff: { to: order[i], task: `step ${i}` } })).dispatch;
    assert.equal(d.depth, i + 1);
  }
  const last = await hub.callback(d.token, { status: "done", reply: "one more?", handoff: { to: order[3], task: "too deep" } });
  assert.equal(last.ok, true);
  assert.equal(last.dispatch, null);
  assert.ok(kinds(hub).includes("handoff_refused"));
});

test("an agent can't hand work to itself", async () => {
  const { hub } = makeHub();
  const { dispatch } = await hub.createTask("builder", "x");
  const r = await hub.callback(dispatch.token, { status: "done", reply: "me again", handoff: { to: "builder", task: "loop" } });
  assert.equal(r.dispatch, null);
});

test("hand-off to an unknown agent throws and writes nothing", async () => {
  const { hub } = makeHub();
  const { dispatch } = await hub.createTask("router", "x");
  await assert.rejects(() => hub.callback(dispatch.token, { status: "done", reply: "?", handoff: { to: "nobody", task: "x" } }));
  assert.equal((await hub.callback(dispatch.token, { status: "done", reply: "ok" })).ok, true);
});

test("waiting parks the card until a person decides", async () => {
  const { hub } = makeHub();
  const { card, dispatch } = await hub.createTask("writer", "Reply to the customer");
  await hub.callback(dispatch.token, { status: "waiting", reply: "Draft ready for your OK", note: "Needs approval" });
  assert.equal(col(hub, card), "waiting");
  assert.equal(hub.decide(card, "approve").ok, true);
  assert.equal(col(hub, card), "done");
  assert.equal(hub.decide(card, "approve").code, 409); // can't approve twice
});

test("a person can reject, and the decision is in the log", async () => {
  const { hub } = makeHub();
  const { card, dispatch } = await hub.createTask("writer", "x");
  await hub.callback(dispatch.token, { status: "waiting", reply: "Draft" });
  hub.decide(card, "reject", "Too pushy");
  assert.equal(col(hub, card), "rejected");
  const ev = hub.state().events.find((e) => e.kind === "decision");
  assert.deepEqual(ev.data, { decision: "reject", note: "Too pushy" });
});

test("only Waiting cards can be decided", async () => {
  const { hub } = makeHub();
  const { card } = await hub.createTask("writer", "x");
  assert.equal(hub.decide(card, "approve").code, 409);
  assert.equal(hub.decide("c_missing", "approve").code, 404);
  assert.equal(hub.decide(card, "maybe").code, 400);
});

test("a run that fails to start burns its token and asks a person", async () => {
  const { hub } = makeHub();
  const { card, dispatch } = await hub.createTask("researcher", "x");
  hub.dispatched(card, { ok: false, error: "runner said 503" });
  assert.equal(col(hub, card), "waiting");
  assert.equal((await hub.callback(dispatch.token, { status: "done", reply: "late" })).code, 401);
});

test("the event log only grows and tells the whole story", async () => {
  const { hub } = makeHub();
  const { card, dispatch } = await hub.createTask("router", "x");
  hub.dispatched(card, { ok: true, fellBack: "runner said 500" });
  const r = await hub.callback(dispatch.token, { status: "done", reply: "to writer", handoff: { to: "writer", task: "y" } });
  await hub.callback(r.dispatch.token, { status: "waiting", reply: "draft" });
  hub.decide(r.dispatch.card, "approve");
  assert.deepEqual(kinds(hub), ["task", "started", "reply", "handoff", "reply", "decision"]);
  const seqs = hub.state().events.map((e) => e.seq);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
  assert.equal(hub.state(seqs[3]).events.length, 2); // `since` returns only newer events
});
