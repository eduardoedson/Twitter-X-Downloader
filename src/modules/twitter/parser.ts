import { extensionFromUrl } from '../shared/filename';

export interface Variant {
  bitrate?: number;
  contentType: string;
  url: string;
}

export interface MediaItem {
  type: 'video' | 'gif' | 'photo';
  bestUrl: string;
  variants?: Variant[];
  posterUrl?: string;
  durationMs?: number;
}

export interface TweetMedia {
  tweetId: string;
  username: string;
  media: MediaItem[];
}

interface RawMedia {
  type?: string;
  media_url_https?: string;
  video_info?: {
    duration_millis?: number;
    variants?: Array<{ bitrate?: number; content_type?: string; url?: string }>;
  };
}

interface RawTweetLegacy {
  id_str?: string;
  extended_entities?: { media?: RawMedia[] };
}

interface RawTweetResult {
  rest_id?: string;
  legacy?: RawTweetLegacy;
  core?: {
    user_results?: { result?: RawUserResult };
    user_result?: { result?: RawUserResult };
  };
}

interface RawUserResult {
  legacy?: { screen_name?: string };
  core?: { screen_name?: string };
}

export function extractTweets(
  root: unknown,
  out: Map<string, TweetMedia> = new Map(),
): Map<string, TweetMedia> {
  walk(root, out, new WeakSet());
  return out;
}

function walk(node: unknown, out: Map<string, TweetMedia>, seen: WeakSet<object>): void {
  if (!node || typeof node !== 'object') return;
  if (seen.has(node as object)) return;
  seen.add(node as object);

  const candidate = node as RawTweetResult;
  const legacy = candidate.legacy;
  const tweetId = candidate.rest_id ?? legacy?.id_str;
  if (tweetId && legacy?.extended_entities?.media?.length) {
    const username =
      candidate.core?.user_results?.result?.legacy?.screen_name ??
      candidate.core?.user_results?.result?.core?.screen_name ??
      candidate.core?.user_result?.result?.legacy?.screen_name ??
      candidate.core?.user_result?.result?.core?.screen_name ??
      '';
    const media = legacy.extended_entities.media
      .map(parseMediaItem)
      .filter((m): m is MediaItem => m !== null);
    if (media.length && !out.has(tweetId)) {
      out.set(tweetId, { tweetId, username, media });
    }
  }

  if (Array.isArray(node)) {
    for (const v of node) walk(v, out, seen);
    return;
  }
  for (const k of Object.keys(node)) {
    walk((node as Record<string, unknown>)[k], out, seen);
  }
}

interface RawSyndicationTweet {
  id_str?: string;
  user?: { screen_name?: string };
  mediaDetails?: RawMedia[];
  quoted_tweet?: RawSyndicationTweet;
}

// Parses cdn.syndication.twimg.com/tweet-result, which is keyed by tweet ID and
// therefore cannot mix up media of neighbouring tweets. When the tweet itself
// has no media, the quoted tweet's media is what the user sees in the card.
export function tweetFromSyndication(raw: unknown): TweetMedia | null {
  const tweet = raw as RawSyndicationTweet | null;
  if (!tweet?.id_str) return null;
  const media = (tweet.mediaDetails ?? [])
    .map(parseMediaItem)
    .filter((m): m is MediaItem => m !== null);
  if (media.length) {
    return { tweetId: tweet.id_str, username: tweet.user?.screen_name ?? '', media };
  }
  return tweet.quoted_tweet ? tweetFromSyndication(tweet.quoted_tweet) : null;
}

function toOriginalPhotoUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    u.searchParams.set('name', 'orig');
    return u.toString();
  } catch {
    return rawUrl;
  }
}

export function filenameForTweet(
  username: string,
  tweetId: string,
  item: MediaItem,
  index: number,
  total: number,
  template = '{username}-{tweetId}',
): string {
  // Multi-media tweets always need a distinct name per file.
  const pattern = total > 1 && !template.includes('{n}') ? `${template}-{n}` : template;
  const now = new Date();
  const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const values: Record<string, string> = {
    username: username || 'x',
    tweetId,
    n: String(index + 1),
    type: item.type,
    date,
  };
  const base =
    pattern
      .replace(/\{(username|tweetId|n|type|date)\}/g, (_, key: string) => values[key])
      .replace(/[\\/:*?"<>|]/g, '_')
      .trim() || `${values.username}-${tweetId}`;
  const ext = item.type === 'photo' ? extensionFromUrl(item.bestUrl, 'jpg') : 'mp4';
  return `${base}.${ext}`;
}

function parseMediaItem(m: RawMedia | undefined): MediaItem | null {
  if (!m || !m.type) return null;

  if (m.type === 'photo') {
    if (!m.media_url_https) return null;
    return { type: 'photo', bestUrl: toOriginalPhotoUrl(m.media_url_https) };
  }

  if (m.type === 'video' || m.type === 'animated_gif') {
    const variants: Variant[] = (m.video_info?.variants ?? [])
      .filter((v): v is { bitrate?: number; content_type: string; url: string } =>
        typeof v.url === 'string' && typeof v.content_type === 'string',
      )
      .map((v) => ({
        bitrate: v.bitrate,
        contentType: v.content_type,
        url: v.url,
      }));

    const mp4s = variants.filter(
      (v) =>
        v.contentType === 'video/mp4' &&
        !/(?:^|\/)(?:init|initialization)\.mp4(?:\?|$)/i.test(v.url) &&
        !/\/aud\//.test(v.url) &&
        !/\/(?:aud|vid)\/[^/]+\/0\/0\//.test(v.url),
    );
    const hls = variants.find((v) =>
      /(?:application\/x-mpegurl|application\/vnd\.apple\.mpegurl)/i.test(v.contentType),
    );
    const best = mp4s.sort((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0))[0] ?? hls;
    if (!best) return null;

    return {
      type: m.type === 'animated_gif' ? 'gif' : 'video',
      bestUrl: best.url,
      variants,
      posterUrl: m.media_url_https,
      durationMs: m.video_info?.duration_millis,
    };
  }

  return null;
}

