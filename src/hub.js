// Agent HQ core: task board, single-use callback tokens, depth-limited hand-offs and a human approval step.
// Pure logic. Storage is any `sql.exec(query, ...binds)` that returns { toArray(), one() } (Cloudflare Durable
// Object SQLite in production, node:sqlite in tests), so the same SQL runs in both places.

export const MAX_DEPTH = 3; // max agent-to-agent hand-offs per task chain (caps cost and runaway loops)
export const TOKEN_TTL = 24 * 3600e3; // reply tokens expire after a day
export const CALLBACK_STATUSES = new Set(["done", "waiting", "progress"]);
export const COLUMNS = ["running", "waiting", "done", "rejected"];

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS cards (id TEXT PRIMARY KEY, agent TEXT NOT NULL, title TEXT NOT NULL, col TEXT NOT NULL,
     note TEXT, parent TEXT, depth INTEGER NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL)`,
  // Only the SHA-256 of each reply token is stored, so a database leak can't be used to post fake results.
  `CREATE TABLE IF NOT EXISTS replies (hash TEXT PRIMARY KEY, card TEXT NOT NULL, agent TEXT NOT NULL,
     depth INTEGER NOT NULL, created INTEGER NOT NULL, used INTEGER)`,
  // Append-only audit log: every task, reply, hand-off and human decision lands here and is never updated.
  `CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, agent TEXT,
     card TEXT, data TEXT NOT NULL, ts INTEGER NOT NULL)`,
  "CREATE INDEX IF NOT EXISTS cards_by_col ON cards (col, updated)",
];

const enc = new TextEncoder();
export async function sha256hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", enc.encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
export function newToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export class Hub {
  /**
   * @param {object} o
   * @param {{exec: Function}} o.sql      storage
   * @param {(fn: Function) => any} o.tx  run fn atomically (all writes land or none do)
   * @param {Array<{id: string, name: string, role: string}>} o.agents
   * @param {() => number} [o.now]
   */
  constructor({ sql, tx, agents, now = Date.now }) {
    this.sql = sql;
    this.tx = tx;
    this.now = now;
    this.agents = new Map(agents.map((a) => [a.id, a]));
    for (const s of SCHEMA) this.sql.exec(s);
  }

  // A person gives an agent a task. Returns what the caller needs to start the agent run.
  async createTask(agent, text) {
    this.#requireAgent(agent);
    const token = newToken();
    const hash = await sha256hex(token);
    const ts = this.now();
    return this.tx(() => {
      const card = this.#newCard(agent, text, null, 0, "From a person", ts);
      this.sql.exec("INSERT INTO replies (hash, card, agent, depth, created) VALUES (?, ?, ?, 0, ?)", hash, card, agent, ts);
      this.#event("task", agent, card, { text: clip(text, 280) }, ts);
      return { card, dispatch: { card, agent, task: text, token, depth: 0, from: null } };
    });
  }

  // The caller reports whether the agent run actually started. A failed start burns the token and asks a person.
  dispatched(card, result) {
    const ts = this.now();
    this.tx(() => {
      if (result.ok) {
        this.#move(card, "running", result.fellBack ? `Running on backup (${result.fellBack})` : "Agent is working", ts);
        this.#event("started", null, card, { backup: Boolean(result.fellBack) }, ts);
      } else {
        this.#move(card, "waiting", `Didn't start: ${result.error}`, ts);
        this.sql.exec("UPDATE replies SET used = ? WHERE card = ?", ts, card);
        this.#event("start_failed", null, card, { error: result.error }, ts);
      }
    });
  }

  // An agent reports back. "progress" updates are free; "done" or "waiting" spends the single-use token.
  async callback(token, cb) {
    if (!CALLBACK_STATUSES.has(cb.status)) return { ok: false, code: 400, error: "status must be done, waiting or progress" };
    const ts = this.now();
    const hash = await sha256hex(token);
    const row = this.sql.exec("SELECT * FROM replies WHERE hash = ?", hash).toArray()[0];
    if (!row || row.used || ts - row.created > TOKEN_TTL) return { ok: false, code: 401, error: "reply token is invalid, used or expired" };

    const h = cb.handoff;
    if (h) this.#requireAgent(h.to);
    // A hand-off is refused (not an error) at the depth limit or when an agent tries to hand work to itself.
    const handoffOk = Boolean(h) && cb.status !== "progress" && row.depth < MAX_DEPTH && h.to !== row.agent;
    const next = handoffOk ? newToken() : null;
    const nextHash = next ? await sha256hex(next) : null;

    return this.tx(() => {
      this.#event("reply", row.agent, row.card, { status: cb.status, text: clip(cb.reply, 280) }, ts);
      if (cb.status === "progress") {
        if (cb.note) this.#move(row.card, "running", cb.note, ts);
        return { ok: true, dispatch: null };
      }
      this.sql.exec("UPDATE replies SET used = ? WHERE hash = ?", ts, hash);
      // "waiting" = the agent needs a person: the card parks in Waiting until someone approves or rejects it.
      this.#move(row.card, cb.status === "waiting" ? "waiting" : "done", cb.note ?? null, ts);
      if (h && !handoffOk) this.#event("handoff_refused", row.agent, row.card, { to: h.to, depth: row.depth }, ts);
      if (!handoffOk) return { ok: true, dispatch: null };

      const card = this.#newCard(h.to, h.task, row.card, row.depth + 1, `From ${this.agents.get(row.agent).name}`, ts);
      this.sql.exec("INSERT INTO replies (hash, card, agent, depth, created) VALUES (?, ?, ?, ?, ?)", nextHash, card, h.to, row.depth + 1, ts);
      this.#event("handoff", row.agent, card, { to: h.to, depth: row.depth + 1, text: clip(h.task, 280) }, ts);
      return { ok: true, dispatch: { card, agent: h.to, task: h.task, token: next, depth: row.depth + 1, from: row.agent } };
    });
  }

  // Human in the loop: only a person can clear a Waiting card, and every decision is logged.
  decide(card, decision, note = null) {
    if (!["approve", "reject"].includes(decision)) return { ok: false, code: 400, error: "decision must be approve or reject" };
    const ts = this.now();
    return this.tx(() => {
      const c = this.sql.exec("SELECT col FROM cards WHERE id = ?", card).toArray()[0];
      if (!c) return { ok: false, code: 404, error: "no such card" };
      if (c.col !== "waiting") return { ok: false, code: 409, error: `card is ${c.col}, not waiting` };
      this.#move(card, decision === "approve" ? "done" : "rejected", note, ts);
      this.#event("decision", null, card, { decision, note }, ts);
      return { ok: true };
    });
  }

  state(since = 0) {
    const board = Object.fromEntries(COLUMNS.map((c) => [c, []]));
    for (const c of this.sql.exec("SELECT * FROM cards ORDER BY updated DESC").toArray()) board[c.col].push(c);
    const events = this.sql.exec("SELECT * FROM events WHERE seq > ? ORDER BY seq LIMIT 200", since).toArray()
      .map((e) => ({ ...e, data: JSON.parse(e.data) }));
    return { agents: [...this.agents.values()], board, events, maxDepth: MAX_DEPTH };
  }

  #requireAgent(id) {
    if (!this.agents.has(id)) throw Object.assign(new Error(`unknown agent: ${id}`), { code: 400 });
  }
  #newCard(agent, text, parent, depth, note, ts) {
    const id = `c_${ts.toString(36)}_${newToken().slice(0, 6)}`;
    this.sql.exec(
      "INSERT INTO cards (id, agent, title, col, note, parent, depth, created, updated) VALUES (?, ?, ?, 'running', ?, ?, ?, ?, ?)",
      id, agent, clip(text.replace(/\s+/g, " "), 120), note, parent, depth, ts, ts,
    );
    return id;
  }
  #move(card, col, note, ts) {
    this.sql.exec("UPDATE cards SET col = ?, note = COALESCE(?, note), updated = ? WHERE id = ?", col, note, ts, card);
  }
  #event(kind, agent, card, data, ts) {
    this.sql.exec("INSERT INTO events (kind, agent, card, data, ts) VALUES (?, ?, ?, ?, ?)", kind, agent, card, JSON.stringify(data), ts);
  }
}
