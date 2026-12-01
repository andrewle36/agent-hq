// End-to-end check against a running Worker + the mock runner.
//   1) cp .dev.vars.example .dev.vars
//   2) node examples/mock-runner.mjs        (terminal 1)
//   3) npx wrangler dev --port 8787         (terminal 2)
//   4) node examples/e2e.mjs                (terminal 3)
const BASE = process.env.HQ ?? "http://localhost:8787";
const ADMIN = process.env.ADMIN_TOKEN ?? "change-me-to-a-long-random-string";
const auth = { Authorization: `Bearer ${ADMIN}`, "Content-Type": "application/json" };
const post = (p, b, h = auth) => fetch(BASE + p, { method: "POST", headers: h, body: JSON.stringify(b) });
const state = () => fetch(BASE + "/api/state", { headers: auth }).then((r) => r.json());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (name, pass, info = "") => { console.log(`${pass ? "ok  " : "FAIL"} ${name}${pass ? "" : `  ${info}`}`); if (!pass) failed++; };

async function waitFor(fn, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) { const v = await fn(); if (v) return v; }
  return null;
}

check("state needs the admin token", (await fetch(BASE + "/api/state")).status === 401);
check("unknown agent is refused", (await post("/api/task", { agent: "nobody", text: "x" })).status === 400);
check("callback with a fake token is refused", (await post("/api/callback", { reply_token: "x".repeat(43), status: "done", reply: "hi" }, { "Content-Type": "application/json" })).status === 401);

const { card } = await (await post("/api/task", { agent: "router", text: "Thank-you note to a new customer" })).json();
check("task accepted", Boolean(card));
const draft = await waitFor(async () => (await state()).board.waiting.find((c) => c.agent === "writer" && c.parent === card));
check("router handed off, writer's draft is waiting for a person", Boolean(draft));
check("router card is done", (await state()).board.done.some((c) => c.id === card));

const approve = await post("/api/decide", { card: draft?.id, decision: "approve" });
check("person approves the draft", approve.status === 200);
check("approving twice is refused", (await post("/api/decide", { card: draft?.id, decision: "approve" })).status === 409);

const { card: bad } = await (await post("/api/task", { agent: "researcher", text: "FAIL on purpose" })).json();
const parked = await waitFor(async () => (await state()).board.waiting.find((c) => c.id === bad));
check("a run that can't start parks in Waiting with the reason", /Didn't start: runner said 503/.test(parked?.note ?? ""), parked?.note);

const kinds = (await state()).events.map((e) => e.kind);
check("audit log has the whole story", ["task", "started", "reply", "handoff", "decision", "start_failed"].every((k) => kinds.includes(k)), kinds.join(","));
console.log(failed ? `\n${failed} failed` : "\nall end-to-end checks passed");
process.exit(failed ? 1 : 0);
