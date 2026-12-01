// Starts an agent run on an external runner (any HTTPS endpoint that accepts a task and later POSTs /api/callback).
// Runners are tried in order: if the primary fails, the task falls back to the next one and the card says so.

export function buildTask(d, { agents, maxDepth, callbackUrl }) {
  const me = agents.find((a) => a.id === d.agent);
  return {
    agent: { id: me.id, name: me.name, role: me.role },
    task: d.task,
    handed_by: d.from,
    depth: d.depth,
    max_depth: maxDepth,
    can_hand_off_to: d.depth < maxDepth ? agents.filter((a) => a.id !== d.agent).map(({ id, role }) => ({ id, role })) : [],
    callback_url: callbackUrl,
    reply_token: d.token,
  };
}

/**
 * @param {object} d             dispatch from Hub (card, agent, task, token, depth, from)
 * @param {Array<{url: string, token?: string}>} runners  in order of preference
 * @param {object} opts          { agents, maxDepth, callbackUrl, fetch }
 * @returns {Promise<{ok: boolean, error?: string, fellBack?: string}>}
 */
export async function dispatch(d, runners, { fetch: doFetch = fetch, timeoutMs = 15000, ...opts }) {
  if (!runners.length) return { ok: false, error: "no runner configured" };
  const body = JSON.stringify(buildTask(d, opts));
  let firstError = null;
  for (const r of runners) {
    try {
      const res = await doFetch(r.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(r.token ? { Authorization: `Bearer ${r.token}` } : {}) },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) return firstError ? { ok: true, fellBack: firstError } : { ok: true };
      firstError ??= `runner said ${res.status}`;
    } catch (err) {
      firstError ??= `runner unreachable (${err.name === "TimeoutError" ? "timeout" : err.message})`;
    }
  }
  return { ok: false, error: firstError };
}
