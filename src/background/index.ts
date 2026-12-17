import { sanitizeFolder } from '../modules/shared/settings';
import { TWX_DOWNLOAD_MESSAGE_TYPE, TWX_SYNDICATION_MESSAGE_TYPE } from '../modules/twitter/constants';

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

chrome.runtime.onMessage.addListener(
  (
    msg: DownloadMessage | SyndicationMessage,
    _sender,
    sendResponse: (resp: { ok: boolean; id?: number; error?: string; data?: unknown }) => void,
  ) => {
    if (msg?.type === TWX_SYNDICATION_MESSAGE_TYPE && /^\d+$/.test(msg.tweetId)) {
      // The endpoint only allows CORS from platform.twitter.com, so the content
      // script cannot call it; the service worker can, through host_permissions.
      fetch(
        `https://cdn.syndication.twimg.com/tweet-result?id=${msg.tweetId}&token=${syndicationToken(msg.tweetId)}`,
      )
        .then((response) => (response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`))))
        .then((data) => sendResponse({ ok: true, data }))
        .catch((error) => sendResponse({ ok: false, error: String(error) }));
      return true;
    }

    if (
      !msg ||
      msg.type !== TWX_DOWNLOAD_MESSAGE_TYPE ||
      !msg.url
    ) {
      return;
    }

    chrome.downloads.download(
      {
        url: msg.url,
        filename: withFolder(msg.subfolder, sanitizeFilename(msg.filename ?? 'x-video.mp4')),
        saveAs: !!msg.saveAs,
      },
      (id) => {
        if (chrome.runtime.lastError || !id) {
          sendResponse({ ok: false, error: chrome.runtime.lastError?.message });
        } else {
          sendResponse({ ok: true, id });
        }
      },
    );
    return true;
  },
);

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
