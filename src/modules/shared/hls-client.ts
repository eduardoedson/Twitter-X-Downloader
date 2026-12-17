import { TWX_HLS_PORT } from '../twitter/constants';
import type { HlsQuality } from '../twitter/hls';
import { getSettings } from './settings';

export interface HlsPortRequest {
  url: string;
  filename: string;
  quality: HlsQuality;
  subfolder: string;
  saveAs: boolean;
}

export type HlsPortMessage =
  | { kind: 'progress'; fraction: number }
  | { kind: 'done'; ok: true }
  | { kind: 'done'; ok: false; error: string; unsupported?: boolean };

/** Thrown when the browser has no offscreen documents, so the page must do the work. */
export class OffscreenUnsupportedError extends Error {}

/**
 * Rebuilds an HLS video in the extension's offscreen document and saves it
 * with chrome.downloads, so it honours the subfolder and "ask where to save"
 * settings and does not hold the whole video in the page's memory.
 */
export function downloadHlsInExtension(
  url: string,
  filename: string,
  quality: HlsQuality,
  onProgress: (fraction: number) => void,
): Promise<void> {
  const { subfolder, saveAs } = getSettings();
  return new Promise((resolve, reject) => {
    let settled = false;
    const port = chrome.runtime.connect({ name: TWX_HLS_PORT });
    port.onMessage.addListener((message: HlsPortMessage) => {
      if (message.kind === 'progress') {
        onProgress(message.fraction);
        return;
      }
      settled = true;
      port.disconnect();
      if (message.ok) resolve();
      else if (message.unsupported) reject(new OffscreenUnsupportedError(message.error));
      else reject(new Error(message.error));
    });
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      if (!settled) reject(new Error('The extension stopped while saving the video.'));
    });
    const request: HlsPortRequest = { url, filename, quality, subfolder, saveAs };
    port.postMessage(request);
  });
}
