// A stand-in agent runner for local testing. In production this is an LLM agent (for example a Claude Code
// routine or any agent framework) that receives the task JSON, does the work, and POSTs to callback_url.
//
//   node examples/mock-runner.mjs            (listens on :8799)
//
// Rules it follows so you can watch every path:
//   router      hands every task to the writer
//   writer      returns a draft as "waiting" (a person must approve it)
//   others      finish with "done"
//   "FAIL" in a task makes the runner answer 503 (to see the fallback / failed-start path)
import { createServer } from "node:http";

const PORT = Number(process.env.PORT ?? 8799);
const reply = (t, body) =>
  fetch(t.callback_url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ reply_token: t.reply_token, ...body }) })
    .then((r) => console.log(`  ↳ callback ${r.status} for ${t.agent.id}`))
    .catch((e) => console.error("  ↳ callback failed", e.message));

createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const t = JSON.parse(raw || "{}");
  console.log(`task for ${t.agent?.id} (depth ${t.depth}): ${t.task}`);
  if (t.task?.includes("FAIL")) return res.writeHead(503).end();
  res.writeHead(202, { "Content-Type": "application/json" }).end('{"ok":true}');

  await new Promise((r) => setTimeout(r, 300));
  await reply(t, { status: "progress", reply: "Working on it", note: "Reading the task" });
  const canHand = t.can_hand_off_to.some((a) => a.id === "writer");
  if (t.agent.id === "router" && canHand) {
    await reply(t, { status: "done", reply: "This is a writing job. Sending to the writer.", handoff: { to: "writer", task: `Draft: ${t.task}` } });
  } else if (t.agent.id === "writer") {
    await reply(t, { status: "waiting", reply: `Draft ready:\n\n${t.task.replace(/^Draft: /, "")}\n\n(Approve to send.)`, note: "Draft needs your OK" });
  } else {
    await reply(t, { status: "done", reply: `${t.agent.name} finished: ${t.task}` });
  }
}).listen(PORT, () => console.log(`mock runner on http://localhost:${PORT}`));
