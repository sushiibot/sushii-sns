import { tracedFetch } from "./http";

// One subscription per host, shared by downloads and monitor polls.
const retryAt = new Map<string, number>();
const QUOTA_RECHECK_MS = 60 * 60 * 1000;

export async function fetchRapidApi(req: Request): Promise<Response> {
  const host = new URL(req.url).hostname;
  const until = retryAt.get(host);
  if (until && until > Date.now()) {
    throw new Error(`${host} on cooldown until ${new Date(until).toISOString()}`);
  }
  retryAt.delete(host);

  const response = await tracedFetch(req);
  if (response.status !== 429) return response;

  const retryAfter = response.headers.get("retry-after")?.trim();
  const now = Date.now();
  let next = retryAfter && /^\d+$/.test(retryAfter)
    ? now + Number(retryAfter) * 1000
    : Date.parse(retryAfter ?? "");

  // A burst limit alone shouldn't disable the subscription for an hour.
  if (!Number.isFinite(next) || next <= now) {
    const body = await response.clone().text().catch(() => "");
    if (!/exceeded.{0,50}quota|quota.{0,50}exceeded/i.test(body)) return response;
    next = now + QUOTA_RECHECK_MS;
  }
  retryAt.set(host, Math.max(next, retryAt.get(host) ?? 0));
  return response;
}
