const STORAGE_KEY = 'twxDownloaded';
const HISTORY_LIMIT = 5000;

/** Tweet ID -> time of the last successful download (ms). */
type History = Record<string, number>;

let history: History = {};
let started = false;
const listeners = new Set<() => void>();

function read(): Promise<History> {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get({ [STORAGE_KEY]: {} }, (items) => {
        void chrome.runtime.lastError;
        resolve((items?.[STORAGE_KEY] as History | undefined) ?? {});
      });
    } catch {
      resolve({});
    }
  });
}

/** Loads the history once and keeps it in sync with other tabs. */
export async function watchHistory(listener?: () => void): Promise<void> {
  if (listener) listeners.add(listener);
  if (started) return;
  started = true;
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !(STORAGE_KEY in changes)) return;
      history = (changes[STORAGE_KEY].newValue as History | undefined) ?? {};
      for (const fn of Array.from(listeners)) fn();
    });
  } catch {
    // Extension context invalidated.
  }
  history = await read();
}

export function isDownloaded(tweetId: string): boolean {
  return tweetId in history;
}

export async function markDownloaded(tweetIds: string[]): Promise<void> {
  const latest = { ...(await read()) };
  const now = Date.now();
  for (const id of tweetIds) latest[id] = now;
  const entries = Object.entries(latest);
  const trimmed =
    entries.length > HISTORY_LIMIT
      ? Object.fromEntries(entries.sort((a, b) => b[1] - a[1]).slice(0, HISTORY_LIMIT))
      : latest;
  history = trimmed;
  await chrome.storage.local.set({ [STORAGE_KEY]: trimmed });
}

export async function historySize(): Promise<number> {
  return Object.keys(await read()).length;
}

export async function clearHistory(): Promise<void> {
  history = {};
  await chrome.storage.local.remove(STORAGE_KEY);
}
