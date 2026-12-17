import { describe, expect, it } from 'vitest';
import { BoundedMap } from '../src/modules/shared/bounded-map';
import { sanitizeFolder } from '../src/modules/shared/settings';
import { selectPlaylists } from '../src/modules/twitter/hls';

describe('BoundedMap', () => {
  it('drops the oldest entries past its limit', () => {
    const map = new BoundedMap<string, number>(2);
    map.set('a', 1).set('b', 2).set('a', 3).set('c', 4);
    expect([...map.keys()]).toEqual(['a', 'c']);
  });
});

describe('sanitizeFolder', () => {
  it('keeps nested folders and removes unsafe parts', () => {
    expect(sanitizeFolder(' Twitter\\Media/ ')).toBe('Twitter/Media');
    expect(sanitizeFolder('../a:b/..')).toBe('a_b');
    expect(sanitizeFolder('')).toBe('');
  });
});

describe('selectPlaylists', () => {
  const master = [
    '#EXTM3U',
    '#EXT-X-MEDIA:NAME="Audio",TYPE=AUDIO,GROUP-ID="audio-128000",URI="/ext_tw_video/1/pu/pl/mp4a/128000/a.m3u8"',
    '#EXT-X-MEDIA:NAME="Audio",TYPE=AUDIO,GROUP-ID="audio-64000",URI="/ext_tw_video/1/pu/pl/mp4a/64000/b.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=300000,RESOLUTION=480x270',
    '/ext_tw_video/1/pu/pl/avc1/480x270/low.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720',
    '/ext_tw_video/1/pu/pl/avc1/1280x720/high.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360',
    '/ext_tw_video/1/pu/pl/avc1/640x360/mid.m3u8',
  ].join('\n');
  const base = 'https://video.twimg.com/ext_tw_video/1/pu/pl/master.m3u8';

  it('picks the rendition matching the preference and the best audio', () => {
    expect(selectPlaylists(master, base).video).toContain('high.m3u8');
    expect(selectPlaylists(master, base, 'medium').video).toContain('mid.m3u8');
    expect(selectPlaylists(master, base, 'smallest').video).toContain('low.m3u8');
    expect(selectPlaylists(master, base).audio).toContain('/128000/');
  });
});
