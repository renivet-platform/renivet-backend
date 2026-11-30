export const RETENTION_DAYS = 90;
export const MAX_RECENT_PRODUCTS = 20;
export const MAX_RECENT_SEARCHES = 10;
const RETENTION_MS = RETENTION_DAYS * 24 * 60 * 60 * 1000;

export interface RecentItem { occurredAt: string | Date; [key: string]: unknown; }
export interface PublicPolicyWindow { state: string; approved: boolean; validFrom?: string | Date | null; validTo?: string | Date | null; }

export function normalizeSearchQuery(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().replace(/\s+/g, ' ').toLocaleLowerCase();
  return normalized.length > 0 && normalized.length <= 200 ? normalized : null;
}

export function pruneRecent<T extends RecentItem>(items: readonly T[], limit: number, now = new Date()): T[] {
  if (!Number.isSafeInteger(limit) || limit < 1) return [];
  const cutoff = now.getTime() - RETENTION_MS;
  return items
    .filter((item) => { const timestamp = new Date(item.occurredAt).getTime(); return Number.isFinite(timestamp) && timestamp >= cutoff && timestamp <= now.getTime(); })
    .sort((left, right) => new Date(right.occurredAt).getTime() - new Date(left.occurredAt).getTime())
    .slice(0, limit);
}

export function isPolicyPubliclyEffective(policy: PublicPolicyWindow, now = new Date()): boolean {
  if (policy.state !== 'PUBLISHED' || policy.approved !== true || !Number.isFinite(now.getTime())) return false;
  const start = policy.validFrom == null ? -Infinity : new Date(policy.validFrom).getTime();
  const end = policy.validTo == null ? Infinity : new Date(policy.validTo).getTime();
  return Number.isFinite(start) && start <= now.getTime() && end > now.getTime() && end > start;
}
