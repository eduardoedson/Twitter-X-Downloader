// Reads downloadable media straight from the rendered tweet. Used when neither
// the captured API responses nor the syndication endpoint know the tweet.
import { mediaIdFromUrl, tweetBoundary } from './detect';
import type { MediaItem, TweetMedia, VideoQualityPreference } from './parser';

// Media IDs of the thumbnails/players rendered in a tweet, in DOM order. This
// is what the user actually sees, so it is the ground truth used to pick and
// validate the media to download.
export function renderedMediaIds(scope: ParentNode | undefined): string[] {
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

export function itemMediaId(item: MediaItem): string | null {
  return mediaIdFromUrl(item.posterUrl ?? item.bestUrl);
}

export function entryMatchesRendered(entry: TweetMedia, renderedIds: string[]): boolean {
  if (renderedIds.length === 0) return true;
  return entry.media.some((item) => {
    const id = itemMediaId(item);
    return id !== null && renderedIds.includes(id);
  });
}

function imageCandidates(image: HTMLImageElement): string[] {
  const candidates = [image.currentSrc, image.src, image.getAttribute('src') ?? ''];
  const srcset = image.getAttribute('srcset');
  if (srcset) {
    for (const entry of srcset.split(',')) candidates.push(entry.trim().split(/\s+/)[0] ?? '');
  }
  return candidates.filter((url, index, all) => url && all.indexOf(url) === index);
}

export function originalPhotoUrl(rawUrl: string): string | null {
  try {
    const url = new URL(rawUrl, 'https://x.com');
    if (url.hostname !== 'pbs.twimg.com' || !url.pathname.startsWith('/media/')) return null;
    url.searchParams.set('name', 'orig');
    return url.toString();
  } catch {
    return null;
  }
}

function appendPhotos(images: Iterable<HTMLImageElement>, media: MediaItem[], seen: Set<string>): void {
  for (const image of images) {
    const bestUrl = imageCandidates(image)
      .map(originalPhotoUrl)
      .find((url): url is string => url !== null);
    if (!bestUrl || seen.has(bestUrl)) continue;
    seen.add(bestUrl);
    media.push({ type: 'photo', bestUrl });
  }
}

/** Publication time and text as rendered, for filename tokens. */
export function tweetMetaFromDom(scope: ParentNode | undefined): Pick<TweetMedia, 'createdAt' | 'text'> {
  if (!scope) return {};
  const createdAt = scope.querySelector('time[datetime]')?.getAttribute('datetime') ?? undefined;
  const text = scope.querySelector<HTMLElement>('[data-testid="tweetText"]')?.textContent?.trim() || undefined;
  return { createdAt, text };
}

export function mediaFromNearbyPhotos(actionBar: HTMLElement): TweetMedia | null {
  const actionRect = actionBar.getBoundingClientRect();
  const actionCenterY = actionRect.top + actionRect.height / 2;
  // Stay inside the tweet's own cell: the nearest photo in the whole document
  // can belong to the tweet above or below.
  const container: ParentNode = tweetBoundary(actionBar) ?? document;
  const nearest = Array.from(
    container.querySelectorAll<HTMLAnchorElement>('a[href*="/status/"][href*="/photo/"]'),
  )
    .filter((link) => link.querySelector('img'))
    .map((link) => {
      const rect = link.getBoundingClientRect();
      return { link, distance: Math.abs(actionCenterY - (rect.top + rect.height / 2)) };
    })
    .sort((a, b) => a.distance - b.distance)[0]?.link;

  const match = nearest?.getAttribute('href')?.match(/^\/([^/]+)\/status\/(\d+)\/photo\//);
  if (!match) return null;

  const [, username, tweetId] = match;
  const images = Array.from(
    container.querySelectorAll<HTMLImageElement>(`a[href*="/status/${tweetId}/photo/"] img`),
  );
  const media: MediaItem[] = [];
  appendPhotos(images, media, new Set());
  return media.length ? { tweetId, username, media, ...tweetMetaFromDom(tweetBoundary(actionBar) ?? undefined) } : null;
}

export function isCompleteMp4Url(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.hostname !== 'video.twimg.com' || !parsed.pathname.endsWith('.mp4')) return false;
    if (/\/aud\//.test(parsed.pathname) || /\/(?:aud|vid)\/[^/]+\/0\/0\//.test(parsed.pathname)) return false;
    const filename = parsed.pathname.split('/').pop()?.toLowerCase();
    return filename !== 'init.mp4' && filename !== 'initialization.mp4';
  } catch {
    return false;
  }
}

function videoResolutionScore(url: string): number {
  const dimensions = url.match(/\/(\d+)x(\d+)\//);
  return dimensions ? Number(dimensions[1]) * Number(dimensions[2]) : 0;
}

function pickByQuality<T>(ranked: T[], quality: VideoQualityPreference): T | undefined {
  if (ranked.length === 0) return undefined;
  if (quality === 'best') return ranked[0];
  if (quality === 'smallest') return ranked[ranked.length - 1];
  return ranked[Math.floor((ranked.length - 1) / 2)];
}

// Builds a twx-hls: source from the separate video/audio playlists the player
// requested, when the master playlist itself was not observed.
function directHlsSource(urls: string[], quality: VideoQualityPreference): string | null {
  const videos = urls
    .map((url) => {
      const dimensions = url.match(/\/pl\/avc1\/(\d+)x(\d+)\/[^/]+\.m3u8(?:\?|$)/);
      return dimensions ? { url, area: Number(dimensions[1]) * Number(dimensions[2]) } : null;
    })
    .filter((item): item is { url: string; area: number } => item !== null)
    .sort((a, b) => b.area - a.area);
  const video = pickByQuality(videos, quality)?.url;
  const audio = urls
    .map((url) => {
      const bitrate = url.match(/\/pl\/mp4a\/(\d+)\/[^/]+\.m3u8(?:\?|$)/)?.[1];
      return bitrate ? { url, bitrate: Number(bitrate) } : null;
    })
    .filter((item): item is { url: string; bitrate: number } => item !== null)
    .sort((a, b) => b.bitrate - a.bitrate)[0]?.url;
  // Audio is optional: videos uploaded without sound have no audio playlist.
  return video ? `twx-hls:${encodeURIComponent(JSON.stringify(audio ? { video, audio } : { video }))}` : null;
}

export function mediaFromDom(
  scope: HTMLElement | undefined,
  tweetId: string,
  quality: VideoQualityPreference = 'best',
): TweetMedia | null {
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

  for (const video of Array.from(scope.querySelectorAll<HTMLVideoElement>('video'))) {
    const poster = video.poster;
    const mediaId = poster.match(/\/(?:ext_tw_video_thumb|amplify_video_thumb|tweet_video_thumb)\/(\d+)\//)?.[1];
    const belongsToVideo = (url: string) =>
      mediaId ? url.includes(`/${mediaId}/`) || url.includes(`_${mediaId}/`) : singleVideoOnPage;
    const ownUrls = resourceUrls.filter(belongsToVideo);
    const hlsMasterUrl = [...ownUrls].reverse().find((url) => /\/pl\/[^/]+\.m3u8(?:\?|$)/.test(url));
    const hlsSource = hlsMasterUrl ?? directHlsSource(ownUrls, quality);
    if (hlsSource) {
      if (!seen.has(hlsSource)) {
        seen.add(hlsSource);
        media.push({ type: 'video', bestUrl: hlsSource, posterUrl: poster || undefined });
      }
      continue;
    }
    const candidates = [
      video.currentSrc,
      video.src,
      ...Array.from(video.querySelectorAll<HTMLSourceElement>('source')).map((source) => source.src),
      ...ownUrls,
    ]
      .filter(isCompleteMp4Url)
      .sort((a, b) => videoResolutionScore(b) - videoResolutionScore(a));
    const bestUrl = pickByQuality(candidates, quality);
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
  const path = statusLink ? new URL(statusLink.getAttribute('href') ?? '', 'https://x.com').pathname : '';
  const username = path.match(/^\/([^/]+)\/status\//)?.[1] ?? '';
  return { tweetId, username, media, ...tweetMetaFromDom(scope) };
}
