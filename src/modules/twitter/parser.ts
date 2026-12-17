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
  /** Publication time as given by the API (parsable by Date). */
  createdAt?: string;
  /** Tweet text, without the trailing media link. */
  text?: string;
}

export type VideoQualityPreference = 'best' | 'medium' | 'smallest';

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
  created_at?: string;
  full_text?: string;
  extended_entities?: { media?: RawMedia[] };
}

interface RawTweetResult {
  rest_id?: string;
  legacy?: RawTweetLegacy;
  note_tweet?: { note_tweet_results?: { result?: { text?: string } } };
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
      out.set(tweetId, {
        tweetId,
        username,
        media,
        createdAt: legacy.created_at,
        text: cleanText(candidate.note_tweet?.note_tweet_results?.result?.text ?? legacy.full_text),
      });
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
  created_at?: string;
  text?: string;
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
    return {
      tweetId: tweet.id_str,
      username: tweet.user?.screen_name ?? '',
      media,
      createdAt: tweet.created_at,
      text: cleanText(tweet.text),
    };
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

function cleanText(text: string | undefined): string | undefined {
  const cleaned = text?.replace(/\s*https:\/\/t\.co\/\w+\s*$/, '').trim();
  return cleaned || undefined;
}

function isoDate(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export const FILENAME_TOKENS = ['username', 'tweetId', 'n', 'type', 'date', 'tweetDate', 'text'] as const;

export function filenameForTweet(
  tweet: Pick<TweetMedia, 'username' | 'tweetId' | 'createdAt' | 'text'>,
  item: MediaItem,
  index: number,
  total: number,
  template = '{username}-{tweetId}',
  now = new Date(),
): string {
  // Multi-media tweets always need a distinct name per file.
  const pattern = total > 1 && !template.includes('{n}') ? `${template}-{n}` : template;
  const published = tweet.createdAt ? new Date(tweet.createdAt) : null;
  const values: Record<string, string> = {
    username: tweet.username || 'x',
    tweetId: tweet.tweetId,
    n: String(index + 1),
    type: item.type,
    date: isoDate(now),
    tweetDate: published && !Number.isNaN(published.getTime()) ? isoDate(published) : isoDate(now),
    text: (tweet.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 60).trim(),
  };
  const base =
    pattern
      .replace(/\{(\w+)\}/g, (token, key: string) => values[key] ?? token)
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
      .replace(/[. ]+$/, '')
      .trim() || `${values.username}-${tweet.tweetId}`;
  const ext = item.type === 'photo' ? extensionFromUrl(item.bestUrl, 'jpg') : 'mp4';
  return `${base}.${ext}`;
}

/** Picks the progressive MP4 matching the quality preference, if the API listed several. */
export function pickVideoVariant(item: MediaItem, quality: VideoQualityPreference): MediaItem {
  if (item.type === 'photo' || !item.variants?.length) return item;
  const mp4s = item.variants
    .filter((variant) => variant.contentType === 'video/mp4' && isCompleteMp4(variant.url))
    .sort((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0));
  if (mp4s.length === 0) return item;
  const index = quality === 'best' ? 0 : quality === 'smallest' ? mp4s.length - 1 : Math.floor((mp4s.length - 1) / 2);
  return { ...item, bestUrl: mp4s[index].url };
}

function isCompleteMp4(url: string): boolean {
  return (
    !/(?:^|\/)(?:init|initialization)\.mp4(?:\?|$)/i.test(url) &&
    !/\/aud\//.test(url) &&
    !/\/(?:aud|vid)\/[^/]+\/0\/0\//.test(url)
  );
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

    const mp4s = variants.filter((v) => v.contentType === 'video/mp4' && isCompleteMp4(v.url));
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

