# Agent HQ

A small, production-shaped **multi-agent task router** on Cloudflare Workers.

A person gives a task to a router agent. The router hands it to a specialist, the specialist can hand off again, and anything that needs a person's OK waits on the board until someone approves or rejects it. Every step goes into an append-only log.

This is a cleaned-up, standalone version of the system I use to run a crew of 26 agents for my own businesses. The agents, data and names here are examples.

```mermaid
sequenceDiagram
  participant P as Person
  participant HQ as Agent HQ (Worker + Durable Object)
  participant R as Agent runner (LLM)
  P->>HQ: POST /api/task {agent, text}
  HQ->>HQ: Running card + single-use reply token (only its hash is stored)
  HQ->>R: task JSON (role, depth, who it may hand off to, callback URL, token)
  R-->>HQ: POST /api/callback {status: progress}
  R-->>HQ: POST /api/callback {status: done, handoff: {to, task}}
  HQ->>R: new card, new token, depth + 1 (refused at max depth)
  R-->>HQ: POST /api/callback {status: waiting}
  P->>HQ: POST /api/decide {approve | reject}
```

## What it guarantees

| Rule | How |
|---|---|
| An agent can't post a result twice or for someone else's task | Each run gets a 256-bit reply token. It works once, expires after 24 h, and only its SHA-256 is stored. |
| Agents can't loop forever or run up the bill | Hand-offs stop at depth 3, and an agent can't hand work to itself. A refused hand-off is logged, not silently dropped. |
| Nothing important happens without a person | An agent that needs approval returns `waiting`. Only `/api/decide` (admin token) can clear it, and only once. |
| A runner outage doesn't lose the task | Runners are tried in order. The card says when the backup was used. If every runner fails, the token is burned and the card waits for a person with the reason. |
| You can always see what happened | Every task, reply, hand-off, refusal and decision is an event in an append-only table. `GET /api/state?since=<seq>` streams only new ones. |
| Partial writes can't corrupt the board | Each step runs in one storage transaction inside a single Durable Object. |

## Run it

Needs Node 22.13+.

```bash
npm install
npm test                        # 21 unit tests, no Cloudflare account needed
cp .dev.vars.example .dev.vars
node examples/mock-runner.mjs   # a fake agent on :8799
npx wrangler dev                # Agent HQ on :8787
node examples/e2e.mjs           # 10 end-to-end checks against the real Workers runtime
```

The unit tests run the **same SQL** as production: `Hub` only needs a `sql.exec()` and a transaction function, so tests pass in `node:sqlite` and the Worker passes the Durable Object's SQLite.

## API

| Call | Auth | Body |
|---|---|---|
| `POST /api/task` | admin | `{ "agent": "router", "text": "..." }` |
| `POST /api/callback` | reply token | `{ "reply_token", "status": "progress"\|"done"\|"waiting", "reply", "note"?, "handoff"?: { "to", "task" } }` |
| `POST /api/decide` | admin | `{ "card", "decision": "approve"\|"reject", "note"? }` |
| `GET /api/state?since=0` | admin | board by column, agents, new events |

The runner can be anything that accepts the task JSON and calls back: a Claude Code routine, an agent framework, or a queue worker. `examples/mock-runner.mjs` shows the contract in 40 lines.

## Design notes

- **One Durable Object, not a database plus a queue.** The board is small and every write must be consistent with the token table. A single object gives serial, transactional writes with no locking code.
- **Runners get a reply token, never the admin token.** A compromised runner can only answer its own open task.
- **Validation happens in the Worker, before the Durable Object call.** Custom fields on errors don't survive the RPC boundary, so the Worker checks agent ids and sizes first and returns clean 4xx errors.
- **Logic is separate from the platform.** `src/hub.js` has no Cloudflare imports, which is what makes the fast local tests possible.

## Lessons from running the full version

- After a deploy, a long-lived Durable Object can keep serving old code until it restarts. Adding a migration that renames the class forced a fresh instance.
- Generating a new token for a runner can silently revoke the old one. The board now records start failures with the runner's exact error, which made this visible in minutes instead of hours.

## Layout

```
src/hub.js        core logic: cards, tokens, hand-offs, approvals, event log
src/dispatch.js   starts a run, with ordered fallback
src/worker.js     HTTP routes, auth, validation, Durable Object wrapper
src/agents.js     example crew
test/             unit tests (node:test + node:sqlite)
examples/         mock runner and end-to-end check
```

MIT licensed.
