import { beforeEach, describe, expect, it } from 'vitest';
import {
  findStructuralActionBar,
  findTweetScope,
  focusedOrVisibleTweet,
  mediaIdFromUrl,
  tweetIdFromActionBar,
  tweetIdNear,
} from '../src/modules/twitter/detect';
import { timeline, tweet } from './fixtures';

function groups(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>('[role="group"]'));
}

describe('tweetIdFromActionBar', () => {
  beforeEach(() => (document.body.innerHTML = ''));

  it('reads the reply link when present', () => {
    document.body.innerHTML = timeline(tweet({ id: '111', replyLink: true }));
    expect(tweetIdFromActionBar(groups()[0])).toBe('111');
  });

  it('reads the views link when present', () => {
    document.body.innerHTML = timeline(tweet({ id: '222', analytics: true }));
    expect(tweetIdFromActionBar(groups()[0])).toBe('222');
  });

  it('uses the <time> permalink of the outer tweet, not the quoted one', () => {
    document.body.innerHTML = timeline(tweet({ id: '333', timeElement: true, quoted: { id: '999', user: 'other' } }));
    expect(tweetIdFromActionBar(groups()[0])).toBe('333');
  });

  // Feed layout from the bug report: no reply link, no views counter and a
  // timestamp that is not a <time> element.
  it('falls back to the bare permalink when there is no <time>', () => {
    document.body.innerHTML = timeline(tweet({ id: '444', quoted: { id: '999', user: 'other' } }));
    expect(tweetIdFromActionBar(groups()[0])).toBe('444');
  });

  it('keeps each action bar on its own tweet', () => {
    document.body.innerHTML = timeline(tweet({ id: '1', top: 0 }), tweet({ id: '2', top: 600 }), tweet({ id: '3', top: 1200 }));
    expect(groups().map(tweetIdFromActionBar)).toEqual(['1', '2', '3']);
  });

  it('ignores role="group" containers that hold media', () => {
    document.body.innerHTML = `
      <div data-testid="cellInnerDiv">
        <div role="group" data-rect="0,0,500,80">
          <a href="/u/status/5/photo/1"><img src="https://pbs.twimg.com/media/X?format=jpg"></a>
          <button>a<svg></svg></button><button>b</button><button>c</button><button>d</button>
        </div>
      </div>`;
    expect(tweetIdFromActionBar(groups()[0])).toBeNull();
  });
});

describe('findStructuralActionBar', () => {
  it('finds the action row when X drops role="group"', () => {
    document.body.innerHTML = timeline(tweet({ id: '555', role: false, photo: true }));
    const article = document.querySelector<HTMLElement>('article')!;
    const bar = findStructuralActionBar(article);
    expect(bar?.classList.contains('actions')).toBe(true);
    expect(tweetIdNear(bar!)).toBe('555');
  });

  it('returns null when no row has enough icon controls', () => {
    document.body.innerHTML = '<article data-testid="tweet"><button data-rect="0,0,30,30"><svg></svg></button></article>';
    expect(findStructuralActionBar(document.querySelector<HTMLElement>('article')!)).toBeNull();
  });
});

describe('findTweetScope', () => {
  it('stays inside the tweet cell', () => {
    document.body.innerHTML = timeline(tweet({ id: '1', top: 0 }), tweet({ id: '2', top: 600, photo: true }));
    const firstBar = groups()[0];
    const scope = findTweetScope(firstBar, '1');
    expect(scope?.querySelector('img')).toBeNull();
    expect(scope?.contains(firstBar)).toBe(true);
  });

  it('includes the media of its own tweet', () => {
    document.body.innerHTML = timeline(tweet({ id: '7', photo: true }));
    expect(findTweetScope(groups()[0], '7')?.querySelector('img')).not.toBeNull();
  });
});

describe('focusedOrVisibleTweet', () => {
  it('prefers the focused tweet', () => {
    document.body.innerHTML = timeline(tweet({ id: '1', top: 0 }), tweet({ id: '2', top: 600 }));
    const second = document.querySelectorAll<HTMLElement>('article')[1];
    second.tabIndex = 0;
    second.focus();
    expect(focusedOrVisibleTweet()).toBe(second);
  });

  it('otherwise picks the most visible one', () => {
    document.body.innerHTML = timeline(tweet({ id: '1', top: -450 }), tweet({ id: '2', top: 50 }));
    (document.activeElement as HTMLElement | null)?.blur();
    expect(focusedOrVisibleTweet()).toBe(document.querySelectorAll('article')[1]);
  });
});

describe('mediaIdFromUrl', () => {
  it('extracts IDs from photo and video thumbnails', () => {
    expect(mediaIdFromUrl('https://pbs.twimg.com/media/GabcXYZ?format=jpg&name=small')).toBe('GabcXYZ');
    expect(mediaIdFromUrl('https://pbs.twimg.com/ext_tw_video_thumb/1234/pu/img/a.jpg')).toBe('1234');
    expect(mediaIdFromUrl('https://pbs.twimg.com/amplify_video_thumb/5678/img/b.jpg')).toBe('5678');
    expect(mediaIdFromUrl('https://example.com/x.jpg')).toBeNull();
  });
});
