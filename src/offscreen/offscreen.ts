// Offscreen document: rebuilds HLS videos into MP4 files away from the X tab.
// The blob URL it returns belongs to the extension, so the service worker can
// save it with chrome.downloads (subfolder, "ask where to save").
import { TWX_OFFSCREEN_HLS, TWX_OFFSCREEN_PROGRESS, TWX_OFFSCREEN_REVOKE } from '../modules/twitter/constants';
import { hlsToMp4, type HlsQuality } from '../modules/twitter/hls';

const BLOB_LIFETIME_MS = 10 * 60_000;

interface BuildRequest {
  type: typeof TWX_OFFSCREEN_HLS;
  jobId: string;
  url: string;
  quality: HlsQuality;
}

interface RevokeRequest {
  type: typeof TWX_OFFSCREEN_REVOKE;
  blobUrl: string;
}

chrome.runtime.onMessage.addListener((message: BuildRequest | RevokeRequest, _sender, sendResponse) => {
  if (message?.type === TWX_OFFSCREEN_REVOKE) {
    URL.revokeObjectURL(message.blobUrl);
    return;
  }
  if (message?.type !== TWX_OFFSCREEN_HLS) return;

  let lastPercent = -1;
  const onProgress = (fraction: number) => {
    const percent = Math.floor(fraction * 100);
    if (percent === lastPercent) return;
    lastPercent = percent;
    chrome.runtime
      .sendMessage({ type: TWX_OFFSCREEN_PROGRESS, jobId: message.jobId, fraction })
      .catch(() => undefined);
  };

  hlsToMp4(message.url, onProgress, message.quality)
    .then((blob) => {
      const blobUrl = URL.createObjectURL(blob);
      // Safety net in case the service worker never asks for the revoke.
      setTimeout(() => URL.revokeObjectURL(blobUrl), BLOB_LIFETIME_MS);
      sendResponse({ ok: true, blobUrl });
    })
    .catch((error: unknown) => sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }));
  return true;
});
