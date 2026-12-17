export type ButtonMode = 'all' | 'media';
export type PhotoQuality = 'orig' | '4096x4096' | 'large' | 'medium';
export type VideoQuality = 'best' | 'medium' | 'smallest';

export interface Settings {
  /** Which tweets get a download button. */
  buttonMode: ButtonMode;
  /** Size requested from pbs.twimg.com for photos. */
  photoQuality: PhotoQuality;
  /** Which rendition of a video to download. */
  videoQuality: VideoQuality;
  /** Keep the IDs of downloaded tweets and mark their buttons. */
  rememberDownloads: boolean;
  /** Tokens: {username} {tweetId} {n} {type} {date} {tweetDate} {text}. */
  filenameTemplate: string;
  /** Folder inside the browser's download folder. Empty = download folder itself. */
  subfolder: string;
  /** Ask where to save each file. */
  saveAs: boolean;
  /** Show a popup when a download fails. */
  showErrorAlerts: boolean;
  /** Log detection and download details to the page console. */
  debugLogging: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  buttonMode: 'all',
  photoQuality: 'orig',
  videoQuality: 'best',
  rememberDownloads: true,
  filenameTemplate: '{username}-{tweetId}',
  subfolder: '',
  saveAs: false,
  showErrorAlerts: true,
  debugLogging: false,
};

let current: Settings = { ...DEFAULT_SETTINGS };
const listeners = new Set<(settings: Settings, previous: Settings) => void>();
let started = false;

function normalize(raw: Partial<Settings> | undefined): Settings {
  return { ...DEFAULT_SETTINGS, ...(raw ?? {}) };
}

export function loadSettings(): Promise<Settings> {
  return new Promise((resolve) => {
    try {
      chrome.storage.sync.get(DEFAULT_SETTINGS, (items) => {
        void chrome.runtime.lastError;
        current = normalize(items as Partial<Settings>);
        resolve(current);
      });
    } catch {
      resolve(current);
    }
  });
}

export function saveSettings(patch: Partial<Settings>): Promise<void> {
  current = { ...current, ...patch };
  return chrome.storage.sync.set(patch);
}

export function getSettings(): Settings {
  return current;
}

/** Loads settings once and keeps them in sync with changes from the options page. */
export function watchSettings(listener?: (settings: Settings, previous: Settings) => void): Promise<Settings> {
  if (listener) listeners.add(listener);
  if (!started) {
    started = true;
    try {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'sync') return;
        const previous = current;
        const patch: Partial<Settings> = {};
        for (const [key, change] of Object.entries(changes)) {
          (patch as Record<string, unknown>)[key] = change.newValue;
        }
        current = normalize({ ...current, ...patch });
        for (const fn of Array.from(listeners)) fn(current, previous);
      });
    } catch {
      // Extension context invalidated: keep the last known settings.
    }
  }
  return loadSettings();
}

/** Splits a user-provided folder into safe path segments. */
export function sanitizeFolder(folder: string): string {
  return folder
    .split(/[\\/]+/)
    .map((part) => part.trim().replace(/[:*?"<>|]/g, '_').replace(/^\.+$/, ''))
    .filter(Boolean)
    .join('/');
}
