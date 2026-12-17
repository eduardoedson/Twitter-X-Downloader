import type { HlsPortMessage, HlsPortRequest } from '../modules/shared/hls-client';
import { sanitizeFolder } from '../modules/shared/settings';
import {
  TWX_COMMAND_DOWNLOAD,
  TWX_CONTEXT_DOWNLOAD,
  TWX_DOWNLOAD_MESSAGE_TYPE,
  TWX_HLS_PORT,
  TWX_OFFSCREEN_HLS,
  TWX_OFFSCREEN_PROGRESS,
  TWX_OFFSCREEN_REVOKE,
  TWX_SYNDICATION_MESSAGE_TYPE,
} from '../modules/twitter/constants';

const OFFSCREEN_PATH = 'src/offscreen/index.html';
const CONTEXT_MENU_ID = 'twx-download-media';
const COMMAND_DOWNLOAD = 'download-tweet';
const X_PAGES = ['https://x.com/*', 'https://twitter.com/*'];

interface DownloadMessage {
  type: typeof TWX_DOWNLOAD_MESSAGE_TYPE;
  url: string;
  filename?: string;
  subfolder?: string;
  saveAs?: boolean;
}

interface SyndicationMessage {
  type: typeof TWX_SYNDICATION_MESSAGE_TYPE;
  tweetId: string;
}

interface ProgressMessage {
  type: typeof TWX_OFFSCREEN_PROGRESS;
  jobId: string;
  fraction: number;
}

// ---------------------------------------------------------------------------
// Messages from content scripts
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener(
  (
    msg: DownloadMessage | SyndicationMessage | ProgressMessage,
    _sender,
    sendResponse: (resp: { ok: boolean; id?: number; error?: string; data?: unknown }) => void,
  ) => {
    if (msg?.type === TWX_OFFSCREEN_PROGRESS) {
      hlsJobs.get(msg.jobId)?.({ kind: 'progress', fraction: msg.fraction });
      return;
    }

    if (msg?.type === TWX_SYNDICATION_MESSAGE_TYPE && /^\d+$/.test(msg.tweetId)) {
      // The endpoint only allows CORS from platform.twitter.com, so the content
      // script cannot call it; the service worker can, through host_permissions.
      fetch(`https://cdn.syndication.twimg.com/tweet-result?id=${msg.tweetId}&token=${syndicationToken(msg.tweetId)}`)
        .then((response) => (response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`))))
        .then((data) => sendResponse({ ok: true, data }))
        .catch((error) => sendResponse({ ok: false, error: String(error) }));
      return true;
    }

    if (!msg || msg.type !== TWX_DOWNLOAD_MESSAGE_TYPE || !msg.url) return;

    startDownload(msg.url, msg.filename ?? 'x-video.mp4', msg.subfolder, msg.saveAs)
      .then((id) => sendResponse({ ok: true, id }))
      .catch((error: unknown) => sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }));
    return true;
  },
);

function startDownload(url: string, filename: string, subfolder?: string, saveAs?: boolean): Promise<number> {
  return new Promise((resolve, reject) => {
    chrome.downloads.download(
      { url, filename: withFolder(subfolder, sanitizeFilename(filename)), saveAs: !!saveAs },
      (id) => {
        if (chrome.runtime.lastError || !id) reject(new Error(chrome.runtime.lastError?.message ?? 'download failed'));
        else resolve(id);
      },
    );
  });
}

// ---------------------------------------------------------------------------
// HLS videos, rebuilt in the offscreen document
// ---------------------------------------------------------------------------

const hlsJobs = new Map<string, (message: HlsPortMessage) => void>();
let creatingOffscreen: Promise<void> | null = null;

class UnsupportedError extends Error {}

async function ensureOffscreenDocument(): Promise<void> {
  if (!chrome.offscreen?.createDocument) throw new UnsupportedError('offscreen documents are not supported');
  const existing = await chrome.runtime.getContexts({
    contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_PATH)],
  });
  if (existing.length > 0) return;
  creatingOffscreen ??= chrome.offscreen
    .createDocument({
      url: OFFSCREEN_PATH,
      reasons: [chrome.offscreen.Reason.BLOBS],
      justification: 'Rebuild HLS video streams into MP4 files for download.',
    })
    .finally(() => (creatingOffscreen = null));
  await creatingOffscreen;
}

function revokeWhenFinished(downloadId: number, blobUrl: string): void {
  const revoke = () => {
    chrome.downloads.onChanged.removeListener(listener);
    chrome.runtime.sendMessage({ type: TWX_OFFSCREEN_REVOKE, blobUrl }).catch(() => undefined);
  };
  const listener = (delta: chrome.downloads.DownloadDelta) => {
    if (delta.id !== downloadId) return;
    if (delta.state?.current === 'complete' || delta.state?.current === 'interrupted') revoke();
  };
  chrome.downloads.onChanged.addListener(listener);
}

async function runHlsJob(request: HlsPortRequest, send: (message: HlsPortMessage) => void): Promise<void> {
  const jobId = crypto.randomUUID();
  hlsJobs.set(jobId, send);
  try {
    await ensureOffscreenDocument();
    const response = (await chrome.runtime.sendMessage({
      type: TWX_OFFSCREEN_HLS,
      jobId,
      url: request.url,
      quality: request.quality,
    })) as { ok?: boolean; blobUrl?: string; error?: string } | undefined;
    if (!response?.ok || !response.blobUrl) throw new Error(response?.error ?? 'the video could not be rebuilt');
    const downloadId = await startDownload(response.blobUrl, request.filename, request.subfolder, request.saveAs);
    revokeWhenFinished(downloadId, response.blobUrl);
    send({ kind: 'done', ok: true });
  } catch (error) {
    send({
      kind: 'done',
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      unsupported: error instanceof UnsupportedError,
    });
  } finally {
    hlsJobs.delete(jobId);
  }
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== TWX_HLS_PORT) return;
  let connected = true;
  port.onDisconnect.addListener(() => (connected = false));
  // The tab may be closed while the video is rebuilt: the download still
  // finishes, only the progress has nowhere to go.
  const send = (message: HlsPortMessage) => {
    if (!connected) return;
    try {
      port.postMessage(message);
    } catch {
      connected = false;
    }
  };
  port.onMessage.addListener((request: HlsPortRequest) => void runHlsJob(request, send));
});

// ---------------------------------------------------------------------------
// Context menu and keyboard shortcut
// ---------------------------------------------------------------------------

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create(
      {
        id: CONTEXT_MENU_ID,
        title: chrome.i18n.getMessage('contextMenuTitle') || 'Download media from this tweet',
        contexts: ['image', 'video', 'link', 'page'],
        documentUrlPatterns: X_PAGES,
      },
      () => void chrome.runtime.lastError,
    );
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== CONTEXT_MENU_ID || tab?.id === undefined) return;
  chrome.tabs
    .sendMessage(tab.id, { type: TWX_CONTEXT_DOWNLOAD, srcUrl: info.srcUrl }, { frameId: info.frameId ?? 0 })
    .catch(() => undefined);
});

chrome.commands.onCommand.addListener((command, tab) => {
  if (command !== COMMAND_DOWNLOAD) return;
  const send = (tabId: number) =>
    chrome.tabs.sendMessage(tabId, { type: TWX_COMMAND_DOWNLOAD }, { frameId: 0 }).catch(() => undefined);
  if (tab?.id !== undefined) {
    void send(tab.id);
    return;
  }
  chrome.tabs.query({ active: true, currentWindow: true }, ([active]) => {
    if (active?.id !== undefined) void send(active.id);
  });
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// Same token the official embed widget derives from the tweet ID.
function syndicationToken(tweetId: string): string {
  return ((Number(tweetId) / 1e15) * Math.PI).toString(36).replaceAll(/(0+|\.)/g, '');
}

function withFolder(folder: string | undefined, filename: string): string {
  const safe = sanitizeFolder(folder ?? '');
  return safe ? `${safe}/${filename}` : filename;
}

function sanitizeFilename(name: string): string {
  return name.replaceAll(/[\\/:*?"<>|]/g, '_').slice(0, 200);
}
