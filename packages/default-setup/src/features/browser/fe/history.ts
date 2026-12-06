import { surfaceStorage } from '@apackdev/sdk/fe';
import { ref as featureRef } from '#generated/ref.ts';

/** This surface's window storage: the prefix is its ref, so these names are scoped to it. */
const storage = surfaceStorage(featureRef('browser'));

export interface HistoryEntry {
  url: string;
  urlKey: string;
  title: string;
  favicon: string;
  visitCount: number;
  typedCount: number;
  lastVisitTime: number;
}

export interface AutocompleteSuggestion {
  url: string;
  title: string;
  favicon: string;
  matchType: 'url' | 'title';
}

function computeUrlKey(url: string): string {
  const parsed = URL.parse(url);
  if (!parsed) return url.toLowerCase();
  const host = parsed.hostname.replace(/^www\./, '').toLowerCase();
  const path = parsed.pathname.replace(/\/$/, '') + parsed.search + parsed.hash;
  return `${parsed.protocol}//${host}${path}`;
}

function frecencyScore(entry: HistoryEntry, now: number): number {
  const ageHours = (now - entry.lastVisitTime) / (1000 * 60 * 60);

  let recency: number;
  if (ageHours < 4) recency = 1.0;
  else if (ageHours < 24) recency = 0.7;
  else if (ageHours < 168) recency = 0.5;
  else if (ageHours < 720) recency = 0.3;
  else recency = 0.1;

  return (entry.visitCount + entry.typedCount) * recency;
}

export function displayUrl(url: string): string {
  return url.replace(/^https?:\/\/(www\.)?/, '');
}

/** Reads persisted browsing history from surface storage (empty array on missing or corrupt JSON). */
export function loadHistory(): HistoryEntry[] {
  try {
    const raw = storage.get('history');
    return raw ? (JSON.parse(raw) as HistoryEntry[]) : [];
  } catch {
    return [];
  }
}

/** Persists browsing history entries to surface storage. */
export function saveHistory(entries: readonly HistoryEntry[]): void {
  storage.set('history', JSON.stringify(entries));
}

/** Pure update returning the next history list after a page visit (or `null` when URL is skipped). */
export function recordVisitInHistory(
  current: readonly HistoryEntry[] | null,
  url: string,
  title: string,
  favicon: string,
  typed: boolean,
  now: number,
): HistoryEntry[] | null {
  if (!url || url === 'about:blank' || url.startsWith('data:')) return null;
  const entries = (current ?? loadHistory()).map(e => ({ ...e }));
  const urlKey = computeUrlKey(url);
  const existing = entries.find(e => e.urlKey === urlKey);

  if (existing) {
    existing.visitCount++;
    if (typed) existing.typedCount++;
    existing.lastVisitTime = now;
    if (title) existing.title = title;
    if (favicon) existing.favicon = favicon;
    // Keep the most "complete" URL (prefer with path over bare domain)
    if (url.length > existing.url.length) existing.url = url;
  } else {
    entries.push({
      url,
      urlKey,
      title: title || '',
      favicon: favicon || '',
      visitCount: 1,
      typedCount: typed ? 1 : 0,
      lastVisitTime: now,
    });
  }

  saveHistory(entries);
  return entries;
}

/** Pure update returning the next history list when a tab's title or favicon changes (or `null` if unchanged). */
export function updateHistoryMetaInEntries(
  current: readonly HistoryEntry[] | null,
  url: string,
  title?: string,
  favicon?: string,
): HistoryEntry[] | null {
  if (!url || url === 'about:blank' || url.startsWith('data:')) return null;
  const base = current ?? loadHistory();
  const urlKey = computeUrlKey(url);
  const idx = base.findIndex(e => e.urlKey === urlKey);
  if (idx === -1) return null;

  const existing = base[idx]!;
  const nextTitle = title && title !== existing.title ? title : existing.title;
  const nextFavicon = favicon && favicon !== existing.favicon ? favicon : existing.favicon;
  if (nextTitle === existing.title && nextFavicon === existing.favicon) return null;

  const entries = base.map((e, i) => (i === idx ? { ...e, title: nextTitle, favicon: nextFavicon } : { ...e }));
  saveHistory(entries);
  return entries;
}

/** Ranks autocomplete suggestions from the given history list using `now` for frecency decay. */
export function autocompleteHistory(
  entries: readonly HistoryEntry[],
  query: string,
  now: number,
  limit = 8,
): AutocompleteSuggestion[] {
  if (!query || query.length < 1) return [];

  const q = query.toLowerCase();
  const scored: { entry: HistoryEntry; score: number; matchType: 'url' | 'title' }[] = [];

  for (const entry of entries) {
    const display = displayUrl(entry.url).toLowerCase();
    let matchType: 'url' | 'title' = 'url';
    let positionBoost = 0;

    if (display.startsWith(q)) {
      positionBoost = 2.0;
    } else if (display.includes(q)) {
      positionBoost = 1.0;
    } else if (entry.title?.toLowerCase().includes(q)) {
      matchType = 'title';
      positionBoost = 0.8;
    } else {
      continue;
    }

    scored.push({
      entry,
      score: frecencyScore(entry, now) * positionBoost,
      matchType,
    });
  }

  scored.sort((a, b) => b.score - a.score);

  return scored.slice(0, limit).map(({ entry, matchType }) => ({
    url: entry.url,
    title: entry.title,
    favicon: entry.favicon,
    matchType,
  }));
}
