import { downloadMany } from '../shared/download';
import { getSettings, watchSettings, type Settings } from '../shared/settings';
import { createDownloadButton, setButtonProgress, setButtonState } from '../shared/ui';
import { hlsToMp4, saveBlob } from './hls';
import {
  TWX_GRAPHQL_MESSAGE_SOURCE,
  TWX_GRAPHQL_MESSAGE_TYPE,
  TWX_GRAPHQL_REPLAY_TYPE,
  TWX_SYNDICATION_MESSAGE_TYPE,
} from './constants';
import {
  extractTweets,
  filenameForTweet,
  tweetFromSyndication,
  type MediaItem,
  type TweetMedia,
} from './parser';

const tweetMediaCache = new Map<string, TweetMedia>();
// Reposts and quoted tweets can expose a different tweet ID in the DOM than the
// one in the API payload. Media IDs taken from thumbnails match in both places.
const mediaIdCache = new Map<string, TweetMedia>();
const cacheListeners = new Set<() => void>();
const TWEET_SELECTOR = 'article[data-testid="tweet"], [role="article"]';

let twitterModuleStarted = false;
let scanTimer: number | undefined;

function bindGraphqlListener() {
  globalThis.addEventListener('message', (event) => {
    if (event.source !== window || event.origin !== globalThis.location.origin) return;
    const data = event.data as { source?: string; type?: string; data?: unknown } | undefined;
    if (!data || data.source !== TWX_GRAPHQL_MESSAGE_SOURCE || data.type !== TWX_GRAPHQL_MESSAGE_TYPE) return;
    const found = extractTweets(data.data);
    if (found.size === 0) return;
    for (const entry of found.values()) cacheTweetMedia(entry);
    for (const listener of Array.from(cacheListeners)) listener();
  });

  // Ask the MAIN-world interceptor to resend requests that completed before this
  // document_idle content script was able to attach its listener.
  window.postMessage(
    { source: TWX_GRAPHQL_MESSAGE_SOURCE, type: TWX_GRAPHQL_REPLAY_TYPE },
    '*',
  );
}

function tweetIdFromArticle(article: HTMLElement): string | null {
  const links = article.querySelectorAll<HTMLAnchorElement>('a[href*="/status/"]');
  for (const link of Array.from(links)) {
    const m = link.getAttribute('href')?.match(/\/status\/(\d+)/);
    if (m) return m[1];
  }
  return null;
}

function articleHasMedia(article: HTMLElement): boolean {
  return !!article.querySelector(
    'video, [data-testid="videoComponent"], [data-testid="videoPlayer"], ' +
      '[data-testid="tweetPhoto"], a[href*="/photo/"]',
  );
}

function findActionBar(article: HTMLElement): HTMLElement | null {
  const groups = article.querySelectorAll<HTMLElement>('[role="group"]');

  // The current X UI no longer exposes stable data-testid values on every
  // action. The reply link remains a reliable structural marker of the bar.
  for (const group of Array.from(groups)) {
    if (group.closest(TWEET_SELECTOR) !== article) continue;
    if (group.querySelector('a[href*="/compose/post?in_reply_to="]')) return group;
  }

  // Compatibility with older variants of the X interface.
  for (const group of Array.from(groups)) {
    if (group.closest(TWEET_SELECTOR) !== article) continue;
    if (
      group.querySelector(
        '[data-testid="reply"], [data-testid="retweet"], [data-testid="unretweet"], ' +
          '[data-testid="like"], [data-testid="unlike"], [data-testid="bookmark"], ' +
          '[data-testid="removeBookmark"], [data-testid="share"]',
      )
    ) {
      return group;
    }
  }

  return null;
}

function sharedScope(first: HTMLElement, second: HTMLElement): HTMLElement | undefined {
  let current: HTMLElement | null = first;
  while (current && current !== document.body) {
    if (current.contains(second)) return current;
    current = current.parentElement;
  }
  return undefined;
}

function findPermalinkActionBar(tweetId: string): {
  actionBar: HTMLElement;
  scope?: HTMLElement;
} | null {
  const mediaNodes = Array.from(
    document.querySelectorAll<HTMLElement>(
      `a[href*="/status/${tweetId}/photo/"] img, video, ` +
        '[data-testid="videoComponent"], [data-testid="videoPlayer"]',
    ),
  ).filter((node) => {
    const rect = node.getBoundingClientRect();
    return rect.width >= 180 && rect.height >= 180;
  });
  const mediaNode = mediaNodes.sort((a, b) => {
    const areaA = a.getBoundingClientRect().width * a.getBoundingClientRect().height;
    const areaB = b.getBoundingClientRect().width * b.getBoundingClientRect().height;
    return areaB - areaA;
  })[0];
  if (!mediaNode) return null;

  const mediaRect = mediaNode.getBoundingClientRect();
  const candidates = Array.from(document.querySelectorAll<HTMLElement>('[role="group"]'))
    .filter((group) => !group.querySelector('.twx-btn-wrap'))
    .map((group) => {
      const rect = group.getBoundingClientRect();
      const controls = group.querySelectorAll('button, a, [role="button"]').length;
      const horizontalOverlap = Math.min(rect.right, mediaRect.right) - Math.max(rect.left, mediaRect.left);
      return {
        group,
        controls,
        horizontalOverlap,
        distance: Math.abs(rect.top - mediaRect.bottom),
        rect,
      };
    })
    .filter(
      ({ controls, horizontalOverlap, rect }) =>
        controls >= 4 &&
        horizontalOverlap > Math.min(120, mediaRect.width / 2) &&
        rect.height > 0 &&
        rect.height <= 140 &&
        rect.top >= mediaRect.top,
    )
    .sort((a, b) => a.distance - b.distance);

  const actionBar = candidates[0]?.group;
  if (!actionBar) return null;
  return { actionBar, scope: sharedScope(mediaNode, actionBar) };
}

function mediaIdFromUrl(url: string | undefined): string | null {
  if (!url) return null;
  return (
    url.match(
      /\/(?:ext_tw_video_thumb|amplify_video_thumb|tweet_video_thumb|media)\/([^/?.]+)/,
    )?.[1] ?? null
  );
}

function cacheTweetMedia(entry: TweetMedia): void {
  tweetMediaCache.set(entry.tweetId, entry);
  for (const item of entry.media) {
    const mediaId = mediaIdFromUrl(item.posterUrl ?? item.bestUrl);
    if (mediaId) mediaIdCache.set(mediaId, entry);
  }
}

// Media IDs of the thumbnails/players rendered in the clicked tweet, in DOM
// order. This is what the user actually sees, so it is the ground truth used
// to pick and validate the media to download.
function renderedMediaIds(scope: HTMLElement | undefined): string[] {
  if (!scope) return [];
  const urls = [
    ...Array.from(scope.querySelectorAll<HTMLVideoElement>('video')).map((video) => video.poster),
    ...Array.from(scope.querySelectorAll<HTMLImageElement>('img[src*="pbs.twimg.com/"]')).map(
      (image) => image.currentSrc || image.src,
    ),
  ];
  const ids = urls.map(mediaIdFromUrl).filter((id): id is string => id !== null);
  return ids.filter((id, index) => ids.indexOf(id) === index);
}

function entryMatchesRendered(entry: TweetMedia, renderedIds: string[]): boolean {
  if (renderedIds.length === 0) return true;
  return entry.media.some((item) => {
    const id = mediaIdFromUrl(item.posterUrl ?? item.bestUrl);
    return id !== null && renderedIds.includes(id);
  });
}

function cachedMediaFor(tweetIds: string[], scope?: HTMLElement): TweetMedia | null {
  const renderedIds = renderedMediaIds(scope);
  for (const mediaId of renderedIds) {
    const entry = mediaIdCache.get(mediaId);
    if (entry?.media.length) return entry;
  }
  // A tweet ID is only trusted when its media is what the card renders: the
  // ID read from the action bar can belong to a neighbouring tweet.
  for (const id of tweetIds) {
    const entry = tweetMediaCache.get(id);
    if (entry?.media.length && entryMatchesRendered(entry, renderedIds)) return entry;
  }
  return null;
}

function fetchSyndicationTweet(tweetId: string): Promise<TweetMedia | null> {
  return new Promise((resolve) => {
    const timer = window.setTimeout(() => resolve(null), 4000);
    chrome.runtime.sendMessage(
      { type: TWX_SYNDICATION_MESSAGE_TYPE, tweetId },
      (resp: { ok?: boolean; data?: unknown; error?: string } | undefined) => {
        window.clearTimeout(timer);
        void chrome.runtime.lastError;
        if (!resp?.ok) debugLog('syndication failed', tweetId, resp?.error);
        resolve(resp?.ok ? tweetFromSyndication(resp.data) : null);
      },
    );
  });
}

async function fetchSyndicationMedia(
  tweetIds: string[],
  scope: HTMLElement | undefined,
): Promise<TweetMedia | null> {
  const renderedIds = renderedMediaIds(scope);
  for (const id of tweetIds) {
    const entry = await fetchSyndicationTweet(id);
    if (!entry) continue;
    cacheTweetMedia(entry);
    if (entryMatchesRendered(entry, renderedIds)) return entry;
    debugLog('syndication media does not match the card', id, entry, renderedIds);
  }
  return null;
}

function debugLog(...args: unknown[]): void {
  if (getSettings().debugLogging) console.info('[TWX]', ...args);
}

function notify(message: string): void {
  if (getSettings().showErrorAlerts) alert(`Twitter/X Downloader\n\n${message}`);
}

function withPhotoQuality(item: MediaItem): MediaItem {
  if (item.type !== 'photo') return item;
  try {
    const url = new URL(item.bestUrl);
    if (url.hostname !== 'pbs.twimg.com') return item;
    url.searchParams.set('name', getSettings().photoQuality);
    return { ...item, bestUrl: url.toString() };
  } catch {
    return item;
  }
}

// Resolves as soon as a GraphQL response provides the media, instead of
// polling, and gives up after timeoutMs.
function waitForCachedMedia(
  lookup: () => TweetMedia | null,
  timeoutMs: number,
): Promise<TweetMedia | null> {
  const found = lookup();
  if (found || timeoutMs <= 0) return Promise.resolve(found);
  return new Promise((resolve) => {
    let timer = 0;
    const finish = (value: TweetMedia | null) => {
      cacheListeners.delete(check);
      window.clearTimeout(timer);
      resolve(value);
    };
    const check = () => {
      const value = lookup();
      if (value) finish(value);
    };
    timer = window.setTimeout(() => finish(lookup()), timeoutMs);
    cacheListeners.add(check);
  });
}

// The timeline cell (or tweet article) that owns an element. Anything above it
// also contains other tweets, so media lookups must never leave this boundary.
function tweetBoundary(element: HTMLElement): HTMLElement | null {
  return (
    element.closest<HTMLElement>('[data-testid="cellInnerDiv"]') ??
    element.closest<HTMLElement>(TWEET_SELECTOR)
  );
}

function findTweetScope(actionBar: HTMLElement, tweetId: string): HTMLElement | undefined {
  const boundary = tweetBoundary(actionBar);
  let fallback: HTMLElement | undefined;
  let current: HTMLElement | null = actionBar;
  while (current && current !== document.body) {
    const hasStatusLink = !!current.querySelector(`a[href*="/status/${tweetId}"]`);
    const hasMedia = !!current.querySelector(
      'a[href*="/status/"][href*="/photo/"], video, [data-testid="tweetPhoto"], ' +
        '[data-testid="videoComponent"], [data-testid="videoPlayer"]',
    );

    if (hasStatusLink) fallback ??= current;

    // In a repost, the action bar can reference the timeline item while the
    // media URL references the original tweet. The nearest ancestor containing
    // both the action bar and rendered media is therefore the reliable scope.
    if (hasMedia && (hasStatusLink || current.matches(TWEET_SELECTOR))) {
      return current;
    }
    // A tweet without media must not climb into the timeline container, where
    // the first rendered video would belong to a different tweet.
    if (current === boundary) break;
    current = current.parentElement;
  }
  return fallback ?? actionBar.closest<HTMLElement>(TWEET_SELECTOR) ?? boundary ?? undefined;
}

function mediaTweetId(scope: HTMLElement | undefined): string | null {
  if (!scope) return null;
  const mediaLink = scope.querySelector<HTMLAnchorElement>(
    'a[href*="/status/"][href*="/photo/"], a[href*="/status/"][href*="/video/"]',
  );
  return mediaLink?.getAttribute('href')?.match(/\/status\/(\d+)\/(?:photo|video)\//)?.[1] ?? null;
}

function imageCandidates(image: HTMLImageElement): string[] {
  const candidates = [image.currentSrc, image.src, image.getAttribute('src') ?? ''];
  const srcset = image.getAttribute('srcset');

  if (srcset) {
    for (const entry of srcset.split(',')) {
      candidates.push(entry.trim().split(/\s+/)[0] ?? '');
    }
  }

  return candidates.filter((url, index, all) => url && all.indexOf(url) === index);
}

function originalPhotoUrl(rawUrl: string): string | null {
  try {
    const url = new URL(rawUrl, location.href);
    if (url.hostname !== 'pbs.twimg.com' || !url.pathname.startsWith('/media/')) return null;
    url.searchParams.set('name', 'orig');
    return url.toString();
  } catch {
    return null;
  }
}

function appendPhotos(
  images: Iterable<HTMLImageElement>,
  media: MediaItem[],
  seen: Set<string>,
): void {
  for (const image of images) {
    const bestUrl = imageCandidates(image)
      .map(originalPhotoUrl)
      .find((url): url is string => url !== null);
    if (!bestUrl || seen.has(bestUrl)) continue;
    seen.add(bestUrl);
    media.push({ type: 'photo', bestUrl });
  }
}

function mediaFromNearbyPhotos(actionBar: HTMLElement): TweetMedia | null {
  const actionRect = actionBar.getBoundingClientRect();
  const actionCenterY = actionRect.top + actionRect.height / 2;
  // Stay inside the tweet's own cell: the nearest photo in the whole document
  // can belong to the tweet above or below.
  const container: ParentNode = tweetBoundary(actionBar) ?? document;
  const links = Array.from(
    container.querySelectorAll<HTMLAnchorElement>('a[href*="/status/"][href*="/photo/"]'),
  );

  const nearest = links
    .map((link) => {
      const rect = link.getBoundingClientRect();
      const centerY = rect.top + rect.height / 2;
      return { link, distance: Math.abs(actionCenterY - centerY) };
    })
    .filter(({ link }) => link.querySelector('img'))
    .sort((a, b) => a.distance - b.distance)[0]?.link;

  const match = nearest?.getAttribute('href')?.match(/^\/([^/]+)\/status\/(\d+)\/photo\//);
  if (!match) return null;

  const [, username, tweetId] = match;
  const escapedId = CSS.escape(tweetId);
  const matchingImages = Array.from(
    container.querySelectorAll<HTMLImageElement>(
      `a[href*="/status/${escapedId}/photo/"] img`,
    ),
  );
  const media: MediaItem[] = [];
  appendPhotos(matchingImages, media, new Set());
  return media.length ? { tweetId, username, media } : null;
}

function mediaFromDom(scope: HTMLElement | undefined, tweetId: string): TweetMedia | null {
  if (!scope) return null;

  const media: MediaItem[] = [];
  const seen = new Set<string>();

  const resourceUrls = performance
    .getEntriesByType('resource')
    .map((entry) => entry.name)
    .filter((url) => url.startsWith('https://video.twimg.com/'));

  // Resource timing entries cover every video on the page. Without a media ID
  // to match against, only trust them when a single player exists.
  const singleVideoOnPage = document.querySelectorAll('video').length <= 1;

  const directHlsSource = (urls: string[]) => {
    const video = urls
      .map((url) => {
        const dimensions = url.match(/\/pl\/avc1\/(\d+)x(\d+)\/[^/]+\.m3u8(?:\?|$)/);
        return dimensions
          ? { url, area: Number(dimensions[1]) * Number(dimensions[2]) }
          : null;
      })
      .filter((item): item is { url: string; area: number } => item !== null)
      .sort((a, b) => b.area - a.area)[0]?.url;
    const audio = urls
      .map((url) => {
        const bitrate = url.match(/\/pl\/mp4a\/(\d+)\/[^/]+\.m3u8(?:\?|$)/)?.[1];
        return bitrate ? { url, bitrate: Number(bitrate) } : null;
      })
      .filter((item): item is { url: string; bitrate: number } => item !== null)
      .sort((a, b) => b.bitrate - a.bitrate)[0]?.url;
    // Audio is optional: videos uploaded without sound have no audio playlist.
    return video
      ? `twx-hls:${encodeURIComponent(JSON.stringify(audio ? { video, audio } : { video }))}`
      : null;
  };

  for (const video of Array.from(scope.querySelectorAll<HTMLVideoElement>('video'))) {
    const poster = video.poster;
    const mediaId = poster.match(
      /\/(?:ext_tw_video_thumb|amplify_video_thumb|tweet_video_thumb)\/(\d+)\//,
    )?.[1];
    const belongsToVideo = (url: string) =>
      mediaId ? url.includes(`/${mediaId}/`) || url.includes(`_${mediaId}/`) : singleVideoOnPage;
    const ownUrls = resourceUrls.filter(belongsToVideo);
    const hlsMasterUrl = [...ownUrls]
      .reverse()
      .find((url) => /\/pl\/[^/]+\.m3u8(?:\?|$)/.test(url));
    const hlsSource = hlsMasterUrl ?? directHlsSource(ownUrls);
    if (hlsSource) {
      if (!seen.has(hlsSource)) {
        seen.add(hlsSource);
        media.push({ type: 'video', bestUrl: hlsSource, posterUrl: poster || undefined });
      }
      continue;
    }
    const directCandidates = [
      video.currentSrc,
      video.src,
      ...Array.from(video.querySelectorAll<HTMLSourceElement>('source')).map((source) => source.src),
    ].filter(isCompleteMp4Url);
    const observedCandidates = ownUrls.filter(isCompleteMp4Url);
    const candidates = [...directCandidates, ...observedCandidates];
    const bestUrl = candidates.sort((a, b) => videoResolutionScore(b) - videoResolutionScore(a))[0];
    if (!bestUrl || seen.has(bestUrl)) continue;
    seen.add(bestUrl);
    media.push({ type: 'video', bestUrl, posterUrl: poster || undefined });
  }

  // X can put the selected image candidate in currentSrc/srcset while `src`
  // contains a placeholder. The /media/ path identifies tweet photos without
  // relying on dimensions, which may still be zero while a lazy image settles.
  appendPhotos(scope.querySelectorAll<HTMLImageElement>('img'), media, seen);

  if (media.length === 0) return null;

  const statusLink = scope.querySelector<HTMLAnchorElement>(`a[href*="/status/${tweetId}"]`);
  const username = statusLink?.pathname.match(/^\/([^/]+)\/status\//)?.[1] ?? '';
  return { tweetId, username, media };
}

function isCompleteMp4Url(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.hostname !== 'video.twimg.com' || !parsed.pathname.endsWith('.mp4')) return false;
    if (/\/aud\//.test(parsed.pathname) || /\/(?:aud|vid)\/[^/]+\/0\/0\//.test(parsed.pathname)) {
      return false;
    }
    const filename = parsed.pathname.split('/').pop()?.toLowerCase();
    return filename !== 'init.mp4' && filename !== 'initialization.mp4';
  } catch {
    return false;
  }
}

function videoResolutionScore(url: string): number {
  const dimensions = url.match(/\/(\d+)x(\d+)\//);
  if (!dimensions) return 0;
  return Number(dimensions[1]) * Number(dimensions[2]);
}

function injectButton(actionBar: HTMLElement, tweetId: string, scope?: HTMLElement) {
  // X frequently replaces the action bar while keeping the surrounding article.
  // Check the live DOM instead of permanently marking the article as injected.
  if (actionBar.querySelector(':scope > .twx-btn-wrap')) return;

  // Several detectors can resolve the same tweet. The first live button in the
  // tweet cell wins; removing it here would make detectors steal the button
  // from each other on every scan, since each insertion triggers a new scan.
  const cell =
    actionBar.closest<HTMLElement>('[data-testid="cellInnerDiv"]') ??
    actionBar.closest<HTMLElement>(TWEET_SELECTOR) ??
    scope;
  if (cell?.querySelector('.twx-btn-wrap')) return;
  // Media can render after the action bar; later scans add the button then.
  if (getSettings().buttonMode === 'media' && !articleHasMedia(cell ?? scope ?? actionBar)) return;
  // X keeps previous routes mounted but hidden: a button left there for the
  // same tweet must not block the visible one.
  for (const existing of Array.from(
    document.querySelectorAll<HTMLElement>(`.twx-btn-wrap[data-twx-tweet-id="${CSS.escape(tweetId)}"]`),
  )) {
    if (existing.getClientRects().length > 0) return;
    existing.remove();
  }

  const wrap = document.createElement('div');
  wrap.className = 'twx-btn-wrap';
  wrap.dataset.twxTweetId = tweetId;

  const btn = createDownloadButton('Download tweet media');

  btn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    setButtonState(btn, 'loading');
    // Any unexpected failure must end the loading state instead of leaving the
    // spinner running forever.
    downloadTweetMedia().catch((error: unknown) => {
      console.error('[TWX] download failed', error);
      setButtonState(btn, 'error');
      const message = error instanceof Error ? error.message : String(error);
      notify(
        /context invalidated/i.test(message)
          ? 'The extension was updated. Reload this page (F5) and try again.'
          : `Download failed: ${message}`,
      );
    });
  });

  const downloadTweetMedia = async () => {
    // React may replace the tweet container after the button was injected.
    // Resolve its live container at click time before reading rendered media.
    const liveScope = findTweetScope(btn, tweetId) ?? scope;
    // The action bar's own tweet ID comes first: the media link in the scope may
    // point to a quoted tweet even when the outer tweet has its own video.
    const scopedTweetId = mediaTweetId(liveScope);
    const domData = mediaFromDom(liveScope, scopedTweetId ?? tweetId);
    const pageTweetId = location.pathname.match(/\/status\/(\d+)/)?.[1];
    const candidateIds = [tweetId, scopedTweetId, pageTweetId].filter(
      (id, index, all): id is string => !!id && all.indexOf(id) === index,
    );
    const lookup = () => cachedMediaFor(candidateIds, liveScope);
    // The API response carries progressive MP4 URLs, which download directly
    // and much faster than rebuilding HLS. Wait for it only briefly when the
    // DOM already offers a usable source, and a single time overall.
    const domNeedsApi = !domData || domData.media.some((item) => item.type !== 'photo');
    debugLog('click', {
      tweetId,
      scopedTweetId,
      pageTweetId,
      renderedMediaIds: renderedMediaIds(liveScope),
      domData,
    });
    // Syndication is keyed by the tweet ID, so it is preferred over reading the
    // rendered player, which has to guess which playlist belongs to which video.
    let source = 'api-cache';
    let data = lookup();
    if (!data && domNeedsApi) {
      source = 'syndication';
      data = await fetchSyndicationMedia(candidateIds, liveScope);
    }
    if (!data && domNeedsApi) {
      source = 'api-wait';
      data = await waitForCachedMedia(lookup, domData ? 1200 : 3000);
    }
    if (!data) {
      source = 'dom';
      data = domData;
    }
    if (!data) {
      // The first click can cause X's player to request its HLS playlists. The
      // initial DOM read happens before those resources exist, so inspect the
      // live player once more after the API wait instead of requiring a second click.
      const refreshedScope = findTweetScope(btn, tweetId) ?? liveScope;
      source = 'dom-retry';
      data =
        mediaFromDom(refreshedScope, scopedTweetId ?? tweetId) ??
        mediaFromNearbyPhotos(actionBar);
    }
    if (!data || data.media.length === 0) {
      setButtonState(btn, 'error');
      notify(
        'No downloadable media found for this tweet.\n' +
          'Try opening the tweet on its own page so the API response is captured.',
      );
      return;
    }
    debugLog('resolved', source, data);

    const template = getSettings().filenameTemplate;
    data = { ...data, media: data.media.map(withPhotoQuality) };
    const total = data.media.length;
    const regularItems = data.media
      .map((item, idx) => ({ item, idx }))
      .filter(({ item }) => !item.bestUrl.includes('.m3u8') && !item.bestUrl.startsWith('twx-hls:'));
    const results = await downloadMany(
      regularItems.map(({ item, idx }) => ({
        url: item.bestUrl,
        filename: filenameForTweet(data!.username, data!.tweetId, item, idx, total, template),
      })),
    );

    for (const { item, idx } of data.media
      .map((mediaItem, mediaIndex) => ({ item: mediaItem, idx: mediaIndex }))
      .filter(
        ({ item: mediaItem }) =>
          mediaItem.bestUrl.includes('.m3u8') || mediaItem.bestUrl.startsWith('twx-hls:'),
      )) {
      const filename = filenameForTweet(data.username, data.tweetId, item, idx, total, template);
      try {
        debugLog('rebuilding HLS', item.bestUrl);
        saveBlob(
          await hlsToMp4(item.bestUrl, (fraction) => setButtonProgress(btn, fraction)),
          filename,
        );
        results.push({ ok: true, filename });
      } catch (error) {
        results.push({
          ok: false,
          filename,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    const failures = results.filter((r) => !r.ok);
    if (failures.length === 0) {
      setButtonState(btn, 'ok');
      return;
    }

    setButtonState(btn, 'error');
    const lines = failures.map((f) => `• ${f.filename}: ${f.error ?? 'unknown error'}`);
    notify(`${failures.length} of ${total} download(s) failed:\n\n${lines.join('\n')}`);
  };

  wrap.appendChild(btn);
  actionBar.appendChild(wrap);
}

const STATUS_ID_PATTERN = /\/status\/(\d+)/;

function statusIdFromLink(link: HTMLAnchorElement | null): string | null {
  return link?.getAttribute('href')?.match(STATUS_ID_PATTERN)?.[1] ?? null;
}

function looksLikeActionBar(group: HTMLElement): boolean {
  const controls = group.querySelectorAll('button, a[href], [role="button"]').length;
  const rect = group.getBoundingClientRect();
  return controls >= 4 && rect.height > 0 && rect.height <= 140 && !!group.querySelector('svg');
}

function tweetIdFromActionBar(actionBar: HTMLElement): string | null {
  // Permalink and some timeline variants render reply as a link carrying the ID.
  const replyLink = actionBar.querySelector<HTMLAnchorElement>(
    'a[href*="/compose/post?in_reply_to="]',
  );
  if (replyLink) {
    const id = new URL(replyLink.href, location.href).searchParams.get('in_reply_to');
    if (id) return id;
  }

  // Other role="group" elements (media grids, cards) also contain status
  // links, so everything below only applies to bars shaped like action bars.
  if (!looksLikeActionBar(actionBar)) return null;
  if (actionBar.querySelector('a[href*="/photo/"], a[href*="/video/"], img[src*="/media/"], video')) {
    return null;
  }

  // Profile and home timelines render reply as a plain button. The views
  // counter still links to /status/<id>/analytics inside the same bar.
  const analyticsId = statusIdFromLink(
    actionBar.querySelector<HTMLAnchorElement>('a[href*="/status/"][href*="/analytics"]'),
  );
  if (analyticsId) return analyticsId;

  return tweetIdNear(actionBar);
}

const PERMALINK_PATTERN = /^(?:https?:\/\/[^/]+)?\/[^/]+\/status\/(\d+)\/?(?:[?#]|$)/;
const MEDIA_LINK_PATTERN = /\/status\/(\d+)\/(?:photo|video)\//;

// Walks up to the smallest ancestor that identifies the tweet. The first
// timestamp/permalink in document order is the outer tweet, so quoted tweets
// inside the same cell do not take over. X does not always render the
// timestamp as <time>, so a bare permalink is accepted as well.
function tweetIdNear(actionBar: HTMLElement): string | null {
  const boundary = tweetBoundary(actionBar);
  let current: HTMLElement | null = actionBar.parentElement;
  for (let depth = 0; current && current !== document.body && depth < 25; depth += 1) {
    const timeLink = current.querySelector('a[href*="/status/"] time')?.closest<HTMLAnchorElement>('a');
    const timeId = statusIdFromLink(timeLink ?? null);
    if (timeId) return timeId;
    for (const link of Array.from(current.querySelectorAll<HTMLAnchorElement>('a[href*="/status/"]'))) {
      const id = link.getAttribute('href')?.match(PERMALINK_PATTERN)?.[1];
      if (id) return id;
    }
    if (current === boundary) break;
    current = current.parentElement;
  }
  // Media-only cards still link to /status/<id>/photo/<n>.
  const scope = boundary ?? actionBar.parentElement;
  for (const link of Array.from(scope?.querySelectorAll<HTMLAnchorElement>('a[href*="/status/"]') ?? [])) {
    const id = link.getAttribute('href')?.match(MEDIA_LINK_PATTERN)?.[1];
    if (id) return id;
  }
  return null;
}

// Used when X stops marking the action bar with role="group": the bar is the
// lowest row of at least four icon controls in the tweet, and its container is
// the closest element holding all of them.
function findStructuralActionBar(root: HTMLElement): HTMLElement | null {
  const controls = Array.from(
    root.querySelectorAll<HTMLElement>('button, [role="button"], a[href]'),
  )
    .filter((control) => {
      if (!control.querySelector('svg')) return false;
      if (control.closest('video, [data-testid="videoComponent"], [data-testid="tweetPhoto"]')) return false;
      const owner = control.closest<HTMLElement>(`${TWEET_SELECTOR}, [data-testid="cellInnerDiv"]`);
      return owner === root || (!!owner && root.contains(owner) && !owner.matches(TWEET_SELECTOR));
    })
    .map((control) => ({ control, rect: control.getBoundingClientRect() }))
    .filter(({ rect }) => rect.width > 0 && rect.height > 0 && rect.height <= 60);

  const rows: Array<{ y: number; items: HTMLElement[] }> = [];
  for (const { control, rect } of controls) {
    const y = rect.top + rect.height / 2;
    const row = rows.find((candidate) => Math.abs(candidate.y - y) <= 6);
    if (row) row.items.push(control);
    else rows.push({ y, items: [control] });
  }

  const sorted = rows.filter((row) => row.items.length >= 4).sort((a, b) => b.y - a.y);
  for (const row of sorted) {
    let container: HTMLElement | null = row.items[0].parentElement;
    while (container && !row.items.every((item) => container!.contains(item))) {
      container = container.parentElement;
    }
    if (!container || !root.contains(container)) continue;
    const rect = container.getBoundingClientRect();
    if (rect.height > 80) continue;
    if (container.querySelector('time, img[src*="/media/"], video, [data-testid="tweetText"]')) continue;
    return container;
  }
  return null;
}

function scan() {
  // Start from the action bars because X changes article and media markup
  // often. The tweet ID comes from the reply link, the views link or the
  // timestamp, so bars without a reply link (profile timelines) still work.
  document.querySelectorAll<HTMLElement>('[role="group"]').forEach((actionBar) => {
    if (actionBar.querySelector(':scope > .twx-btn-wrap')) return;
    const tweetId = tweetIdFromActionBar(actionBar);
    if (!tweetId) return;

    const article = findTweetScope(actionBar, tweetId);
    injectButton(actionBar, tweetId, article);
  });

  // Fallback for older X variants where reply is not rendered as a link.
  document.querySelectorAll<HTMLElement>(TWEET_SELECTOR).forEach((article) => {
    if (!articleHasMedia(article)) return;
    const tweetId = tweetIdFromArticle(article);
    const actionBar = findActionBar(article);
    if (tweetId && actionBar) injectButton(actionBar, tweetId, article);
  });

  // Newer X layouts may drop role="group" from the action bar. Locate it from
  // its shape instead, for every tweet that still has no button.
  document
    .querySelectorAll<HTMLElement>(`${TWEET_SELECTOR}, [data-testid="cellInnerDiv"]`)
    .forEach((root) => {
      if (root.querySelector('.twx-btn-wrap')) return;
      if (root.matches('[data-testid="cellInnerDiv"]') && root.querySelector(TWEET_SELECTOR)) return;
      if (root.parentElement?.closest(TWEET_SELECTOR)) return;
      const actionBar = findStructuralActionBar(root);
      if (!actionBar) return;
      const tweetId = tweetIdNear(actionBar);
      if (tweetId) injectButton(actionBar, tweetId, findTweetScope(actionBar, tweetId));
    });

  // When replies are restricted, X omits the reply link used by the primary
  // detector. On a permalink, locate the compact horizontal action group
  // immediately below the tweet media instead.
  // Buttons on replies or recommended posts below must not stop this: only a
  // visible button for the permalink tweet itself counts.
  const permalinkId = location.pathname.match(/\/status\/(\d+)/)?.[1];
  if (permalinkId && !hasVisibleButton(permalinkId)) {
    const match = findPermalinkActionBar(permalinkId);
    if (match) injectButton(match.actionBar, permalinkId, match.scope);
    if (!hasVisibleButton(permalinkId)) logMissingPermalinkButton(permalinkId, match);
  }
}

function hasVisibleButton(tweetId: string): boolean {
  return Array.from(
    document.querySelectorAll<HTMLElement>(`.twx-btn-wrap[data-twx-tweet-id="${CSS.escape(tweetId)}"]`),
  ).some((wrap) => wrap.getClientRects().length > 0);
}

let lastMissingLog = '';
function logMissingPermalinkButton(
  tweetId: string,
  match: { actionBar: HTMLElement; scope?: HTMLElement } | null,
): void {
  // Logged once per tweet, only after the page had time to render its media.
  if (lastMissingLog === tweetId || !document.querySelector('video, img[src*="/media/"]')) return;
  lastMissingLog = tweetId;
  debugLog('no button for permalink tweet', {
    tweetId,
    match,
    groups: Array.from(document.querySelectorAll<HTMLElement>('[role="group"]')).map((group) => ({
      group,
      detectedId: tweetIdFromActionBar(group),
      controls: group.querySelectorAll('button, a[href], [role="button"]').length,
      height: Math.round(group.getBoundingClientRect().height),
      hasButton: !!group.querySelector('.twx-btn-wrap'),
    })),
  });
}

function scheduleScan(delayMs = 400): void {
  if (scanTimer !== undefined) return;
  scanTimer = window.setTimeout(() => {
    scanTimer = undefined;
    scan();
  }, delayMs);
}

function startDomObserver() {
  const root = document.documentElement;
  if (!root) {
    document.addEventListener('DOMContentLoaded', startDomObserver, { once: true });
    return;
  }

  // X performs many small DOM mutations while videos play and counters update.
  // Coalesce them so a full document scan never runs for every individual change.
  const observer = new MutationObserver((mutations) => {
    const hasAddedElements = mutations.some((mutation) =>
      Array.from(mutation.addedNodes).some((node) => node.nodeType === Node.ELEMENT_NODE),
    );
    if (hasAddedElements) scheduleScan();
  });
  observer.observe(root, { childList: true, subtree: true });
  scan();
}

function onSettingsChanged(settings: Settings, previous: Settings): void {
  if (settings.buttonMode === previous.buttonMode) return;
  // Rebuild the buttons so the new visibility rule applies to visible tweets.
  document.querySelectorAll('.twx-btn-wrap').forEach((wrap) => wrap.remove());
  scheduleScan(0);
}

export function initTwitterModule() {
  if (twitterModuleStarted) return;
  twitterModuleStarted = true;
  bindGraphqlListener();
  void watchSettings(onSettingsChanged).finally(startDomObserver);
}

