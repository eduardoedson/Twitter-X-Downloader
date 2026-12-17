import { BoundedMap } from '../shared/bounded-map';
import { downloadMany, type DownloadResult } from '../shared/download';
import { downloadHlsInExtension, OffscreenUnsupportedError } from '../shared/hls-client';
import { isDownloaded, markDownloaded, watchHistory } from '../shared/history';
import { t } from '../shared/i18n';
import { getSettings, watchSettings, type Settings } from '../shared/settings';
import {
  createDownloadButton,
  setButtonProgress,
  setButtonState,
  showMenu,
  showToast,
  type MenuEntry,
  type ToastKind,
} from '../shared/ui';
import {
  TWX_COMMAND_DOWNLOAD,
  TWX_CONTEXT_DOWNLOAD,
  TWX_GRAPHQL_MESSAGE_SOURCE,
  TWX_GRAPHQL_MESSAGE_TYPE,
  TWX_GRAPHQL_REPLAY_TYPE,
  TWX_SYNDICATION_MESSAGE_TYPE,
} from './constants';
import {
  articleHasMedia,
  CELL_SELECTOR,
  findActionBar,
  findPermalinkActionBar,
  findStructuralActionBar,
  findTweetScope,
  focusedOrVisibleTweet,
  mediaIdFromUrl,
  mediaTweetId,
  queryWithin,
  statusIdFromLink,
  TWEET_SELECTOR,
  tweetBoundary,
  tweetIdFromActionBar,
  tweetIdFromArticle,
  tweetIdNear,
} from './detect';
import {
  entryMatchesRendered,
  itemMediaId,
  mediaFromDom,
  mediaFromNearbyPhotos,
  renderedMediaIds,
} from './dom-media';
import { hlsToMp4, saveBlob } from './hls';
import {
  extractTweets,
  filenameForTweet,
  pickVideoVariant,
  tweetFromSyndication,
  type MediaItem,
  type TweetMedia,
} from './parser';

// Both caches are bounded: a tab left open while scrolling the timeline would
// otherwise keep every tweet it ever saw.
const tweetMediaCache = new BoundedMap<string, TweetMedia>(400);
// Reposts and quoted tweets can expose a different tweet ID in the DOM than the
// one in the API payload. Media IDs taken from thumbnails match in both places.
const mediaIdCache = new BoundedMap<string, TweetMedia>(800);
const cacheListeners = new Set<() => void>();
const VIEWER_ROUTE = /\/status\/(\d+)\/(photo|video)\/(\d+)/;
const DIALOG_SELECTOR = '[aria-modal="true"]';

let twitterModuleStarted = false;
let scanTimer: number | undefined;
let lastContextTarget: Element | null = null;

// ---------------------------------------------------------------------------
// Media sources
// ---------------------------------------------------------------------------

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
  // content script was able to attach its listener.
  window.postMessage({ source: TWX_GRAPHQL_MESSAGE_SOURCE, type: TWX_GRAPHQL_REPLAY_TYPE }, '*');
}

function cacheTweetMedia(entry: TweetMedia): void {
  tweetMediaCache.set(entry.tweetId, entry);
  for (const item of entry.media) {
    const mediaId = itemMediaId(item);
    if (mediaId) mediaIdCache.set(mediaId, entry);
  }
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
    try {
      chrome.runtime.sendMessage(
        { type: TWX_SYNDICATION_MESSAGE_TYPE, tweetId },
        (resp: { ok?: boolean; data?: unknown; error?: string } | undefined) => {
          window.clearTimeout(timer);
          void chrome.runtime.lastError;
          if (!resp?.ok) debugLog('syndication failed', tweetId, resp?.error);
          resolve(resp?.ok ? tweetFromSyndication(resp.data) : null);
        },
      );
    } catch (error) {
      window.clearTimeout(timer);
      debugLog('syndication unavailable', error);
      resolve(null);
    }
  });
}

// All candidate IDs are requested at once; the first one (in priority order)
// whose media matches the card wins. The wait is the slowest request, not the
// sum of all of them.
async function fetchSyndicationMedia(tweetIds: string[], scope: HTMLElement | undefined): Promise<TweetMedia | null> {
  const renderedIds = renderedMediaIds(scope);
  const requests = tweetIds.map((id) => fetchSyndicationTweet(id));
  for (const [index, request] of requests.entries()) {
    const entry = await request;
    if (!entry) continue;
    cacheTweetMedia(entry);
    if (entryMatchesRendered(entry, renderedIds)) return entry;
    debugLog('syndication media does not match the card', tweetIds[index], entry, renderedIds);
  }
  return null;
}

// Resolves as soon as a GraphQL response provides the media, instead of
// polling, and gives up after timeoutMs.
function waitForCachedMedia(lookup: () => TweetMedia | null, timeoutMs: number): Promise<TweetMedia | null> {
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

interface ResolveTarget {
  tweetId: string;
  scope?: HTMLElement;
  /** Re-reads the live container; React may have replaced it since. */
  refreshScope?: () => HTMLElement | undefined;
  /** Action bar of the tweet, for the photo-proximity fallback. */
  actionBar?: HTMLElement;
}

async function resolveTweetMedia(target: ResolveTarget): Promise<TweetMedia | null> {
  const quality = getSettings().videoQuality;
  const liveScope = target.refreshScope?.() ?? target.scope;
  // The action bar's own tweet ID comes first: the media link in the scope may
  // point to a quoted tweet even when the outer tweet has its own video.
  const scopedTweetId = mediaTweetId(liveScope);
  const domData = mediaFromDom(liveScope, scopedTweetId ?? target.tweetId, quality);
  const pageTweetId = location.pathname.match(/\/status\/(\d+)/)?.[1];
  const candidateIds = [target.tweetId, scopedTweetId, pageTweetId].filter(
    (id, index, all): id is string => !!id && all.indexOf(id) === index,
  );
  const lookup = () => cachedMediaFor(candidateIds, liveScope);
  // The API response carries progressive MP4 URLs, which download directly
  // and much faster than rebuilding HLS. Wait for it only briefly when the
  // DOM already offers a usable source.
  const domNeedsApi = !domData || domData.media.some((item) => item.type !== 'photo');
  debugLog('resolve', { ...target, scopedTweetId, pageTweetId, renderedMediaIds: renderedMediaIds(liveScope), domData });

  let source = 'api-cache';
  let data = lookup();
  if (!data && domNeedsApi) {
    // Syndication is keyed by the tweet ID, so it is preferred over reading the
    // rendered player, which has to guess which playlist belongs to which video.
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
    // The first click can cause X's player to request its HLS playlists, which
    // did not exist yet at the first DOM read: look at the live player again.
    source = 'dom-retry';
    const refreshed = target.refreshScope?.() ?? liveScope;
    data =
      mediaFromDom(refreshed, scopedTweetId ?? target.tweetId, quality) ??
      (target.actionBar ? mediaFromNearbyPhotos(target.actionBar) : null);
  }
  if (data?.media.length) debugLog('resolved', source, data);
  return data?.media.length ? data : null;
}

// ---------------------------------------------------------------------------
// Downloading
// ---------------------------------------------------------------------------

interface Pick {
  item: MediaItem;
  /** Position within the tweet, used for {n} in the file name. */
  index: number;
}

function debugLog(...args: unknown[]): void {
  if (getSettings().debugLogging) console.info('[TWX]', ...args);
}

function notify(message: string, kind: ToastKind = 'error'): void {
  if (kind === 'error' && !getSettings().showErrorAlerts) return;
  showToast(message, kind);
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return /context invalidated/i.test(message) ? t('errorReload') : t('errorFailed', message);
}

function isHls(item: MediaItem): boolean {
  return item.bestUrl.includes('.m3u8') || item.bestUrl.startsWith('twx-hls:');
}

function withQuality(item: MediaItem): MediaItem {
  const settings = getSettings();
  if (item.type !== 'photo') return pickVideoVariant(item, settings.videoQuality);
  try {
    const url = new URL(item.bestUrl);
    if (url.hostname !== 'pbs.twimg.com') return item;
    url.searchParams.set('name', settings.photoQuality);
    return { ...item, bestUrl: url.toString() };
  } catch {
    return item;
  }
}

async function downloadHls(url: string, filename: string, onProgress: (fraction: number) => void): Promise<void> {
  const quality = getSettings().videoQuality;
  try {
    await downloadHlsInExtension(url, filename, quality, onProgress);
  } catch (error) {
    if (!(error instanceof OffscreenUnsupportedError)) throw error;
    // Browsers without offscreen documents: rebuild and save from the page.
    debugLog('offscreen unavailable, rebuilding in the page', error.message);
    saveBlob(await hlsToMp4(url, onProgress, quality), filename);
  }
}

/** Downloads the picked items. Returns true when every file was saved. */
async function downloadPicks(
  data: TweetMedia,
  picks: Pick[],
  onProgress?: (fraction: number) => void,
  /** Tweet the user clicked, when it differs from the media's own tweet (repost, quote). */
  sourceTweetId?: string,
): Promise<boolean> {
  const settings = getSettings();
  const total = data.media.length;
  const prepared = picks.map(({ item, index }) => {
    const ready = withQuality(item);
    return { item: ready, filename: filenameForTweet(data, ready, index, total, settings.filenameTemplate) };
  });

  const results: DownloadResult[] = await downloadMany(
    prepared.filter(({ item }) => !isHls(item)).map(({ item, filename }) => ({ url: item.bestUrl, filename })),
  );
  for (const { item, filename } of prepared.filter(({ item: candidate }) => isHls(candidate))) {
    try {
      debugLog('rebuilding HLS', item.bestUrl);
      await downloadHls(item.bestUrl, filename, (fraction) => onProgress?.(fraction));
      results.push({ ok: true, filename });
    } catch (error) {
      results.push({ ok: false, filename, error: error instanceof Error ? error.message : String(error) });
    }
  }

  const failures = results.filter((result) => !result.ok);
  if (failures.length < results.length && settings.rememberDownloads) {
    const ids = sourceTweetId && sourceTweetId !== data.tweetId ? [data.tweetId, sourceTweetId] : [data.tweetId];
    void markDownloaded(ids).catch((error) => debugLog('history not saved', error));
  }
  if (failures.length === 0) return true;
  const lines = failures.map((failure) => `• ${failure.filename}: ${failure.error ?? '?'}`);
  notify(`${t('errorSomeFailed', [String(failures.length), String(results.length)])}\n${lines.join('\n')}`);
  return false;
}

function allPicks(data: TweetMedia): Pick[] {
  return data.media.map((item, index) => ({ item, index }));
}

function thumbnailUrl(item: MediaItem): string | undefined {
  const raw = item.type === 'photo' ? item.bestUrl : item.posterUrl;
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    url.searchParams.set('name', 'thumb');
    return url.toString();
  } catch {
    return undefined;
  }
}

function coverPick(item: MediaItem, index: number): Pick | null {
  if (!item.posterUrl) return null;
  try {
    const url = new URL(item.posterUrl);
    url.searchParams.set('name', 'orig');
    return { item: { type: 'photo', bestUrl: url.toString() }, index };
  } catch {
    return null;
  }
}

function itemLabel(item: MediaItem, index: number): string {
  const n = String(index + 1);
  if (item.type === 'photo') return t('menuPhoto', n);
  if (item.type === 'gif') return t('menuGif', n);
  return t('menuVideo', n);
}

/** Entries of the "choose what to download" menu. */
function menuEntries(data: TweetMedia, run: (picks: Pick[]) => void): MenuEntry[] {
  const entries: MenuEntry[] = [];
  if (data.media.length > 1) {
    entries.push({ label: t('menuAll', String(data.media.length)), onSelect: () => run(allPicks(data)) });
  }
  data.media.forEach((item, index) => {
    entries.push({ label: itemLabel(item, index), thumbnailUrl: thumbnailUrl(item), onSelect: () => run([{ item, index }]) });
  });
  data.media.forEach((item, index) => {
    const cover = item.type === 'photo' ? null : coverPick(item, index);
    if (cover) {
      entries.push({
        label: t('menuCover', String(index + 1)),
        thumbnailUrl: thumbnailUrl(item),
        onSelect: () => run([cover]),
      });
    }
  });
  return entries;
}

/** Runs a download task with the button showing its progress and outcome. */
function runWithButton(btn: HTMLButtonElement, task: () => Promise<boolean | 'idle'>): void {
  setButtonState(btn, 'loading');
  task()
    .then((outcome) => {
      if (outcome === 'idle') restoreIdleState(btn);
      else setButtonState(btn, outcome ? 'ok' : 'error');
    })
    .catch((error: unknown) => {
      console.error('[TWX] download failed', error);
      setButtonState(btn, 'error');
      notify(errorMessage(error));
    });
}

/** Runs a download that has no button of its own (shortcut, context menu). */
function runWithToast(task: () => Promise<boolean | 'idle'>): void {
  showToast(t('toastStarted'), 'info', 2000);
  task()
    .then((outcome) => {
      if (outcome === true) showToast(t('toastDone'), 'success');
    })
    .catch((error: unknown) => {
      console.error('[TWX] download failed', error);
      notify(errorMessage(error));
    });
}

function restoreIdleState(btn: HTMLButtonElement): void {
  const tweetId = btn.closest<HTMLElement>('.twx-btn-wrap')?.dataset.twxTweetId;
  if (tweetId && getSettings().rememberDownloads && isDownloaded(tweetId)) markButtonDownloaded(btn);
  else setButtonState(btn, 'idle');
}

function markButtonDownloaded(btn: HTMLButtonElement): void {
  setButtonState(btn, 'ok');
  btn.title = t('buttonAlreadyDownloaded');
}

/**
 * Attaches click (download everything), Shift+click and right-click (choose
 * what to download) to a button. `pickDefault` narrows the plain click, e.g.
 * to the photo open in the media viewer.
 */
function bindButton(
  btn: HTMLButtonElement,
  target: () => ResolveTarget | null,
  pickDefault: (data: TweetMedia) => Pick[] = allPicks,
): void {
  let clickedId: string | undefined;
  const resolve = async () => {
    const resolveTarget = target();
    clickedId = resolveTarget?.tweetId;
    const data = resolveTarget ? await resolveTweetMedia(resolveTarget) : null;
    if (!data) notify(t('errorNoMedia'));
    return data;
  };
  const progress = (fraction: number) => setButtonProgress(btn, fraction);

  const openMenu = () =>
    runWithButton(btn, async () => {
      const data = await resolve();
      if (!data) return false;
      const sourceId = clickedId;
      showMenu(btn, menuEntries(data, (picks) => runWithButton(btn, () => downloadPicks(data, picks, progress, sourceId))));
      return 'idle';
    });

  btn.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (btn.classList.contains('twx-btn--loading')) return;
    if (event.shiftKey) {
      openMenu();
      return;
    }
    runWithButton(btn, async () => {
      const data = await resolve();
      if (!data) return false;
      return downloadPicks(data, pickDefault(data), progress, clickedId);
    });
  });
  btn.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (!btn.classList.contains('twx-btn--loading')) openMenu();
  });
}

// ---------------------------------------------------------------------------
// Buttons
// ---------------------------------------------------------------------------

function injectButton(actionBar: HTMLElement, tweetId: string, scope?: HTMLElement) {
  // X frequently replaces the action bar while keeping the surrounding article.
  // Check the live DOM instead of permanently marking the article as injected.
  if (actionBar.querySelector(':scope > .twx-btn-wrap')) return;

  // Several detectors can resolve the same tweet. The first live button in the
  // tweet cell wins; removing it here would make detectors steal the button
  // from each other on every scan, since each insertion triggers a new scan.
  const cell =
    actionBar.closest<HTMLElement>(CELL_SELECTOR) ?? actionBar.closest<HTMLElement>(TWEET_SELECTOR) ?? scope;
  if (cell?.querySelector('.twx-btn-wrap:not(.twx-btn-wrap--viewer)')) return;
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
  const btn = createDownloadButton(t('buttonLabel'));
  if (getSettings().rememberDownloads && isDownloaded(tweetId)) markButtonDownloaded(btn);

  bindButton(btn, () => ({
    tweetId,
    scope,
    actionBar,
    refreshScope: () => findTweetScope(btn, tweetId) ?? scope,
  }));

  wrap.appendChild(btn);
  actionBar.appendChild(wrap);
}

// Floating button in the full-screen media viewer (/status/<id>/photo/<n>).
// A plain click saves the item on screen; Shift/right-click lists them all.
function syncViewerButton(): void {
  const route = location.pathname.match(VIEWER_ROUTE);
  const dialog = route ? document.querySelector<HTMLElement>(DIALOG_SELECTOR) : null;
  document.querySelectorAll('.twx-btn-wrap--viewer').forEach((wrap) => {
    if (!dialog || !dialog.contains(wrap)) wrap.remove();
  });
  if (!dialog || dialog.querySelector('.twx-btn-wrap--viewer')) return;

  const wrap = document.createElement('div');
  wrap.className = 'twx-btn-wrap twx-btn-wrap--viewer';
  const btn = createDownloadButton(t('viewerButtonLabel'));
  bindButton(
    btn,
    () => {
      const current = location.pathname.match(VIEWER_ROUTE);
      return current ? { tweetId: current[1], scope: dialog } : null;
    },
    (data) => {
      const position = Number(location.pathname.match(VIEWER_ROUTE)?.[3] ?? 0) - 1;
      const item = data.media[position];
      return item ? [{ item, index: position }] : allPicks(data);
    },
  );
  wrap.appendChild(btn);
  dialog.appendChild(wrap);
}

// ---------------------------------------------------------------------------
// Context menu and keyboard shortcut
// ---------------------------------------------------------------------------

function downloadFromContextMenu(srcUrl: string | undefined): void {
  const target = lastContextTarget;
  if (!target) {
    notify(t('errorNoTweet'));
    return;
  }
  const dialog = target.closest<HTMLElement>(DIALOG_SELECTOR);
  const viewerId = dialog ? location.pathname.match(VIEWER_ROUTE)?.[1] : undefined;
  const boundary = tweetBoundary(target);
  const linkId = statusIdFromLink(target.closest<HTMLAnchorElement>('a[href*="/status/"]'));
  const buttonId = boundary?.querySelector<HTMLElement>('.twx-btn-wrap[data-twx-tweet-id]')?.dataset.twxTweetId;
  const tweetId =
    viewerId ?? linkId ?? buttonId ?? (target instanceof HTMLElement ? tweetIdNear(target) : null);
  if (!tweetId) {
    notify(t('errorNoTweet'));
    return;
  }
  const scope = dialog ?? (target instanceof HTMLElement ? findTweetScope(target, tweetId) : undefined);
  const video = target.closest('video') ?? boundary?.querySelector('video');
  const wantedId = mediaIdFromUrl(srcUrl) ?? mediaIdFromUrl(video?.poster);

  runWithToast(async () => {
    const data = await resolveTweetMedia({ tweetId, scope });
    if (!data) {
      notify(t('errorNoMedia'));
      return false;
    }
    const index = wantedId ? data.media.findIndex((item) => itemMediaId(item) === wantedId) : -1;
    const picks = index >= 0 ? [{ item: data.media[index], index }] : allPicks(data);
    return downloadPicks(data, picks, undefined, tweetId);
  });
}

function downloadFromShortcut(): void {
  const viewerRoute = location.pathname.match(VIEWER_ROUTE);
  const viewerButton = viewerRoute ? document.querySelector<HTMLButtonElement>('.twx-btn-wrap--viewer .twx-btn') : null;
  if (viewerButton) {
    viewerButton.click();
    return;
  }
  const article = focusedOrVisibleTweet();
  if (!article) {
    notify(t('errorNoTweet'));
    return;
  }
  const boundary = tweetBoundary(article) ?? article;
  const button = boundary.querySelector<HTMLButtonElement>('.twx-btn-wrap:not(.twx-btn-wrap--viewer) .twx-btn');
  if (button) {
    button.scrollIntoView({ block: 'nearest' });
    button.click();
    return;
  }
  // No button (e.g. "only tweets with media" mode hides it): download anyway.
  const actionBar = findActionBar(article) ?? findStructuralActionBar(article);
  const tweetId = (actionBar && tweetIdNear(actionBar)) ?? tweetIdFromArticle(article);
  if (!tweetId) {
    notify(t('errorNoTweet'));
    return;
  }
  runWithToast(async () => {
    const data = await resolveTweetMedia({ tweetId, scope: article, actionBar: actionBar ?? undefined });
    if (!data) {
      notify(t('errorNoMedia'));
      return false;
    }
    return downloadPicks(data, allPicks(data), undefined, tweetId);
  });
}

function bindExtensionMessages(): void {
  document.addEventListener('contextmenu', (event) => (lastContextTarget = event.target as Element), true);
  try {
    chrome.runtime.onMessage.addListener((message: { type?: string; srcUrl?: string }) => {
      if (message?.type === TWX_CONTEXT_DOWNLOAD) downloadFromContextMenu(message.srcUrl);
      else if (message?.type === TWX_COMMAND_DOWNLOAD) downloadFromShortcut();
    });
  } catch {
    // Extension context invalidated.
  }
}

// ---------------------------------------------------------------------------
// Scanning
// ---------------------------------------------------------------------------

// Elements added since the last scan. Only their tweets are inspected, so a
// counter update or a new reply does not trigger a walk over the whole page.
const pendingRoots = new Set<Element>();
let fullScanPending = true;
const FULL_SCAN_THRESHOLD = 60;

function scanRoots(): ParentNode[] {
  if (fullScanPending || pendingRoots.size > FULL_SCAN_THRESHOLD) {
    fullScanPending = false;
    pendingRoots.clear();
    return [document];
  }
  const roots = new Set<Element>();
  for (const node of pendingRoots) {
    if (!node.isConnected) continue;
    roots.add(node.closest(CELL_SELECTOR) ?? node.closest(TWEET_SELECTOR) ?? node);
  }
  pendingRoots.clear();
  // Drop roots nested in another root: the outer one covers them.
  return Array.from(roots).filter(
    (root) => !Array.from(roots).some((other) => other !== root && other.contains(root)),
  );
}

function scanRoot(root: ParentNode): void {
  // Start from the action bars because X changes article and media markup
  // often. The tweet ID comes from the reply link, the views link, the
  // timestamp or the permalink, so bars without a reply link still work.
  for (const actionBar of queryWithin(root, '[role="group"]')) {
    if (actionBar.querySelector(':scope > .twx-btn-wrap')) continue;
    if (actionBar.closest(DIALOG_SELECTOR) && location.pathname.match(VIEWER_ROUTE)) continue;
    const tweetId = tweetIdFromActionBar(actionBar);
    if (tweetId) injectButton(actionBar, tweetId, findTweetScope(actionBar, tweetId));
  }

  // Fallback for older X variants where reply is not rendered as a link.
  for (const article of queryWithin(root, TWEET_SELECTOR)) {
    if (!articleHasMedia(article)) continue;
    const tweetId = tweetIdFromArticle(article);
    const actionBar = findActionBar(article);
    if (tweetId && actionBar) injectButton(actionBar, tweetId, article);
  }

  // Newer X layouts may drop role="group" from the action bar. Locate it from
  // its shape instead, for every tweet that still has no button.
  for (const tweetRoot of queryWithin(root, `${TWEET_SELECTOR}, ${CELL_SELECTOR}`)) {
    if (tweetRoot.querySelector('.twx-btn-wrap')) continue;
    if (tweetRoot.matches(CELL_SELECTOR) && tweetRoot.querySelector(TWEET_SELECTOR)) continue;
    if (tweetRoot.parentElement?.closest(TWEET_SELECTOR)) continue;
    const actionBar = findStructuralActionBar(tweetRoot);
    if (!actionBar) continue;
    const tweetId = tweetIdNear(actionBar);
    if (tweetId) injectButton(actionBar, tweetId, findTweetScope(actionBar, tweetId));
  }
}

function scan() {
  for (const root of scanRoots()) scanRoot(root);
  syncViewerButton();

  // When replies are restricted, X omits the reply link used by the primary
  // detector. On a permalink, locate the compact horizontal action group
  // immediately below the tweet media instead. Only a visible button for the
  // permalink tweet itself counts.
  const permalinkId = location.pathname.match(/\/status\/(\d+)\/?$/)?.[1];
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
  if (!getSettings().debugLogging) return;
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

function scheduleScan(delayMs = 400, full = false): void {
  if (full) fullScanPending = true;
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
  // Coalesce them so a scan never runs for every individual change.
  let lastPath = location.pathname;
  const observer = new MutationObserver((mutations) => {
    let added = false;
    for (const mutation of mutations) {
      for (const node of Array.from(mutation.addedNodes)) {
        if (node.nodeType !== Node.ELEMENT_NODE) continue;
        const element = node as Element;
        // Our own buttons and toasts must not trigger scans of their own.
        if (element.matches('.twx-btn-wrap, .twx-toasts, .twx-toast, .twx-menu')) continue;
        pendingRoots.add(element);
        added = true;
      }
    }
    // A route change can reuse every element of the page: look at all of it.
    const pathChanged = location.pathname !== lastPath;
    lastPath = location.pathname;
    if (added || pathChanged) scheduleScan(400, pathChanged);
  });
  observer.observe(root, { childList: true, subtree: true });
  scan();
}

function onSettingsChanged(settings: Settings, previous: Settings): void {
  if (settings.buttonMode === previous.buttonMode && settings.rememberDownloads === previous.rememberDownloads) return;
  // Rebuild the buttons so the new rules apply to the visible tweets.
  document.querySelectorAll('.twx-btn-wrap:not(.twx-btn-wrap--viewer)').forEach((wrap) => wrap.remove());
  scheduleScan(0, true);
}

// History changes in another tab (or "clear history" in the popup) update the
// buttons that are idle or marked here.
function onHistoryChanged(): void {
  const remember = getSettings().rememberDownloads;
  document.querySelectorAll<HTMLElement>('.twx-btn-wrap[data-twx-tweet-id]').forEach((wrap) => {
    const btn = wrap.querySelector<HTMLButtonElement>('.twx-btn');
    if (!btn || btn.classList.contains('twx-btn--loading') || btn.classList.contains('twx-btn--error')) return;
    if (remember && isDownloaded(wrap.dataset.twxTweetId!)) markButtonDownloaded(btn);
    else setButtonState(btn, 'idle');
  });
}

export function initTwitterModule() {
  if (twitterModuleStarted) return;
  twitterModuleStarted = true;
  bindGraphqlListener();
  bindExtensionMessages();
  void Promise.all([watchSettings(onSettingsChanged), watchHistory(onHistoryChanged)]).finally(startDomObserver);
}
