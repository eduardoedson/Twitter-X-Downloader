import { describe, expect, it } from 'vitest';
import { extractTweets, filenameForTweet, pickVideoVariant, tweetFromSyndication, type MediaItem } from '../src/modules/twitter/parser';

const video = {
  type: 'video',
  media_url_https: 'https://pbs.twimg.com/ext_tw_video_thumb/42/pu/img/poster.jpg',
  video_info: {
    duration_millis: 1000,
    variants: [
      { content_type: 'application/x-mpegURL', url: 'https://video.twimg.com/ext_tw_video/42/pu/pl/master.m3u8' },
      { bitrate: 256000, content_type: 'video/mp4', url: 'https://video.twimg.com/ext_tw_video/42/pu/vid/480x270/low.mp4' },
      { bitrate: 2176000, content_type: 'video/mp4', url: 'https://video.twimg.com/ext_tw_video/42/pu/vid/1280x720/high.mp4' },
      { bitrate: 832000, content_type: 'video/mp4', url: 'https://video.twimg.com/ext_tw_video/42/pu/vid/640x360/mid.mp4' },
    ],
  },
};

describe('extractTweets', () => {
  it('finds tweets with media anywhere in a GraphQL payload', () => {
    const payload = {
      data: {
        timeline: {
          instructions: [
            {
              entries: [
                {
                  content: {
                    tweet_results: {
                      result: {
                        rest_id: '100',
                        core: { user_results: { result: { core: { screen_name: 'alice' } } } },
                        legacy: {
                          created_at: 'Wed Dec 16 10:00:00 +0000 2026',
                          full_text: 'Look at this https://t.co/abc123',
                          extended_entities: {
                            media: [{ type: 'photo', media_url_https: 'https://pbs.twimg.com/media/P1.jpg' }, video],
                          },
                        },
                      },
                    },
                  },
                },
                { content: { tweet_results: { result: { rest_id: '101', legacy: { full_text: 'no media' } } } } },
              ],
            },
          ],
        },
      },
    };
    const found = extractTweets(payload);
    expect([...found.keys()]).toEqual(['100']);
    const entry = found.get('100')!;
    expect(entry.username).toBe('alice');
    expect(entry.text).toBe('Look at this');
    expect(entry.media.map((item) => item.type)).toEqual(['photo', 'video']);
    expect(entry.media[0].bestUrl).toContain('name=orig');
    expect(entry.media[1].bestUrl).toContain('high.mp4');
  });
});

describe('tweetFromSyndication', () => {
  it('falls back to the quoted tweet media', () => {
    const entry = tweetFromSyndication({
      id_str: '1',
      mediaDetails: [],
      quoted_tweet: { id_str: '2', user: { screen_name: 'bob' }, created_at: '2026-01-02T03:04:05.000Z', mediaDetails: [video] },
    });
    expect(entry?.tweetId).toBe('2');
    expect(entry?.username).toBe('bob');
    expect(entry?.createdAt).toBe('2026-01-02T03:04:05.000Z');
  });
});

describe('pickVideoVariant', () => {
  const item = extractTweets({ rest_id: '1', legacy: { extended_entities: { media: [video] } } }).get('1')!.media[0];

  it('honours the quality preference', () => {
    expect(pickVideoVariant(item, 'best').bestUrl).toContain('high.mp4');
    expect(pickVideoVariant(item, 'medium').bestUrl).toContain('mid.mp4');
    expect(pickVideoVariant(item, 'smallest').bestUrl).toContain('low.mp4');
  });

  it('leaves photos alone', () => {
    const photo: MediaItem = { type: 'photo', bestUrl: 'https://pbs.twimg.com/media/A?format=png&name=orig' };
    expect(pickVideoVariant(photo, 'smallest')).toBe(photo);
  });
});

describe('filenameForTweet', () => {
  const tweet = { username: 'alice', tweetId: '100', createdAt: 'Wed Dec 16 10:00:00 +0000 2026', text: 'Hello: world/now?' };
  const photo: MediaItem = { type: 'photo', bestUrl: 'https://pbs.twimg.com/media/A?format=png&name=orig' };
  const now = new Date(2026, 11, 17, 12);

  it('keeps the default name', () => {
    expect(filenameForTweet(tweet, photo, 0, 1, undefined, now)).toBe('alice-100.png');
    expect(filenameForTweet(tweet, { type: 'video', bestUrl: 'x' }, 0, 1, undefined, now)).toBe('alice-100.mp4');
  });

  it('adds {n} for tweets with several files', () => {
    expect(filenameForTweet(tweet, photo, 1, 3, '{username}', now)).toBe('alice-2.png');
    expect(filenameForTweet(tweet, photo, 1, 3, '{n}_{username}', now)).toBe('2_alice.png');
  });

  it('fills every token and strips characters Windows rejects', () => {
    expect(filenameForTweet(tweet, photo, 0, 1, '{date} {tweetDate} {type} {text}', now)).toBe(
      '2026-12-17 2026-12-16 photo Hello_ world_now_.png',
    );
  });

  it('keeps unknown tokens literally and never returns an empty name', () => {
    expect(filenameForTweet(tweet, photo, 0, 1, '{nope}', now)).toBe('{nope}.png');
    expect(filenameForTweet(tweet, photo, 0, 1, '   ', now)).toBe('alice-100.png');
  });
});
