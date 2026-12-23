/** Slack Web API calls: the person's own token for statuses, the bot token for everything else. */
export interface SlackStatus {
  text: string;
  emoji: string;
  /** unix seconds; 0 = never */
  expiration: number;
}

export class SlackError extends Error {
  code: string;
  constructor(message: string, code = "") {
    super(message);
    this.code = code;
  }
}

let apiBase = "https://slack.com/api";
/** Points every call at another server (the end-to-end test's fake Slack). */
export function setApiBase(url: string | undefined): void {
  apiBase = (url || "https://slack.com/api").replace(/\/$/, "");
}

/** One Web API call. A body of URLSearchParams is sent as a form; anything else as JSON. */
export async function api(token: string | null, method: string, body: Record<string, unknown> | URLSearchParams = {}, fetcher: typeof fetch = fetch): Promise<any> {
  const form = body instanceof URLSearchParams;
  const res = await fetcher(`${apiBase}/${method}`, {
    method: "POST",
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      "content-type": form ? "application/x-www-form-urlencoded" : "application/json; charset=utf-8",
    },
    body: form ? body : JSON.stringify(body),
  });
  if (res.status === 429) throw new SlackError(`Slack rate limit on ${method}; retry after ${res.headers.get("retry-after") ?? "?"} s`, "ratelimited");
  if (!res.ok) throw new SlackError(`Slack ${method} answered HTTP ${res.status}`, `http_${res.status}`);
  const json = (await res.json()) as { ok: boolean; error?: string; needed?: string };
  if (!json.ok) {
    const hint = json.error === "missing_scope" ? ` (needs the ${json.needed} scope)` : "";
    throw new SlackError(`Slack ${method} failed: ${json.error}${hint}`, json.error ?? "");
  }
  return json;
}

export async function getStatus(token: string, fetcher: typeof fetch = fetch): Promise<SlackStatus> {
  const json = await api(token, "users.profile.get", {}, fetcher);
  const p = json.profile ?? {};
  return { text: p.status_text ?? "", emoji: p.status_emoji ?? "", expiration: Number(p.status_expiration ?? 0) };
}

export async function setStatus(token: string, s: SlackStatus | null, fetcher: typeof fetch = fetch): Promise<void> {
  const profile = s
    ? { status_text: s.text, status_emoji: s.emoji, status_expiration: s.expiration }
    : { status_text: "", status_emoji: "", status_expiration: 0 };
  await api(token, "users.profile.set", { profile }, fetcher);
}
