// Locates tweets, their action bars and their IDs in X's DOM. Everything here
// is free of side effects so it can be tested against saved markup.

export const TWEET_SELECTOR = 'article[data-testid="tweet"], [role="article"]';
export const CELL_SELECTOR = '[data-testid="cellInnerDiv"]';
const MEDIA_SELECTOR =
  'video, [data-testid="videoComponent"], [data-testid="videoPlayer"], ' +
  '[data-testid="tweetPhoto"], a[href*="/photo/"]';

const STATUS_ID_PATTERN = /\/status\/(\d+)/;
const PERMALINK_PATTERN = /^(?:https?:\/\/[^/]+)?\/[^/]+\/status\/(\d+)\/?(?:[?#]|$)/;
const MEDIA_LINK_PATTERN = /\/status\/(\d+)\/(?:photo|video)\//;

/** `root` itself when it matches, followed by its matching descendants. */
export function queryWithin<T extends Element = HTMLElement>(root: ParentNode, selector: string): T[] {
  const own = root instanceof Element && root.matches(selector) ? [root as unknown as T] : [];
  return [...own, ...Array.from(root.querySelectorAll<Element>(selector) as NodeListOf<T & Element>)] as T[];
}

export function articleHasMedia(article: Element): boolean {
  return !!article.querySelector(MEDIA_SELECTOR);
}

export function statusIdFromLink(link: HTMLAnchorElement | null): string | null {
  return link?.getAttribute('href')?.match(STATUS_ID_PATTERN)?.[1] ?? null;
}

export function tweetIdFromArticle(article: HTMLElement): string | null {
  for (const link of Array.from(article.querySelectorAll<HTMLAnchorElement>('a[href*="/status/"]'))) {
    const id = statusIdFromLink(link);
    if (id) return id;
  }
  return null;
}

export function mediaIdFromUrl(url: string | undefined | null): string | null {
  if (!url) return null;
  return (
    url.match(/\/(?:ext_tw_video_thumb|amplify_video_thumb|tweet_video_thumb|media)\/([^/?.]+)/)?.[1] ??
    null
  );
}

// The timeline cell (or tweet article) that owns an element. Anything above it
// also contains other tweets, so media lookups must never leave this boundary.
export function tweetBoundary(element: Element): HTMLElement | null {
  return element.closest<HTMLElement>(CELL_SELECTOR) ?? element.closest<HTMLElement>(TWEET_SELECTOR);
}

export function findActionBar(article: HTMLElement): HTMLElement | null {
  const groups = Array.from(article.querySelectorAll<HTMLElement>('[role="group"]'));

  // The current X UI no longer exposes stable data-testid values on every
  // action. The reply link remains a reliable structural marker of the bar.
  for (const group of groups) {
    if (group.closest(TWEET_SELECTOR) !== article) continue;
    if (group.querySelector('a[href*="/compose/post?in_reply_to="]')) return group;
  }

  // Compatibility with older variants of the X interface.
  for (const group of groups) {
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

export function looksLikeActionBar(group: HTMLElement): boolean {
  const controls = group.querySelectorAll('button, a[href], [role="button"]').length;
  const rect = group.getBoundingClientRect();
  return controls >= 4 && rect.height > 0 && rect.height <= 140 && !!group.querySelector('svg');
}

export function tweetIdFromActionBar(actionBar: HTMLElement): string | null {
  // Permalink and some timeline variants render reply as a link carrying the ID.
  const replyLink = actionBar.querySelector<HTMLAnchorElement>('a[href*="/compose/post?in_reply_to="]');
  if (replyLink) {
    const id = new URL(replyLink.getAttribute('href') ?? '', 'https://x.com').searchParams.get('in_reply_to');
    if (id) return id;
  }

  // Other role="group" elements (media grids, cards) also contain status
  // links, so everything below only applies to bars shaped like action bars.
  if (!looksLikeActionBar(actionBar)) return null;
  if (actionBar.querySelector('a[href*="/photo/"], a[href*="/video/"], img[src*="/media/"], video')) {
    return null;
  }

  // Timelines render reply as a plain button. The views counter, when shown,
  // still links to /status/<id>/analytics inside the same bar.
  const analyticsId = statusIdFromLink(
    actionBar.querySelector<HTMLAnchorElement>('a[href*="/status/"][href*="/analytics"]'),
  );
  if (analyticsId) return analyticsId;

  return tweetIdNear(actionBar);
}

// Walks up to the smallest ancestor that identifies the tweet. The first
// timestamp/permalink in document order is the outer tweet, so quoted tweets
// inside the same cell do not take over. X does not always render the
// timestamp as <time>, so a bare permalink is accepted as well.
export function tweetIdNear(element: HTMLElement): string | null {
  const boundary = tweetBoundary(element);
  let current: HTMLElement | null = element.parentElement;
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
  const scope = boundary ?? element.parentElement;
  for (const link of Array.from(scope?.querySelectorAll<HTMLAnchorElement>('a[href*="/status/"]') ?? [])) {
    const id = link.getAttribute('href')?.match(MEDIA_LINK_PATTERN)?.[1];
    if (id) return id;
  }
  return null;
}

// Used when X stops marking the action bar with role="group": the bar is the
// lowest row of at least four icon controls in the tweet, and its container is
// the closest element holding all of them.
export function findStructuralActionBar(root: HTMLElement): HTMLElement | null {
  const controls = Array.from(root.querySelectorAll<HTMLElement>('button, [role="button"], a[href]'))
    .filter((control) => {
      if (!control.querySelector('svg')) return false;
      if (control.closest('.twx-btn-wrap')) return false;
      if (control.closest('video, [data-testid="videoComponent"], [data-testid="tweetPhoto"]')) return false;
      const owner = control.closest<HTMLElement>(`${TWEET_SELECTOR}, ${CELL_SELECTOR}`);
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
    if (container.getBoundingClientRect().height > 80) continue;
    if (container.querySelector('time, img[src*="/media/"], video, [data-testid="tweetText"]')) continue;
    return container;
  }
  return null;
}

export function findTweetScope(actionBar: HTMLElement, tweetId: string): HTMLElement | undefined {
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
    if (hasMedia && (hasStatusLink || current.matches(TWEET_SELECTOR))) return current;
    // A tweet without media must not climb into the timeline container, where
    // the first rendered video would belong to a different tweet.
    if (current === boundary) break;
    current = current.parentElement;
  }
  return fallback ?? actionBar.closest<HTMLElement>(TWEET_SELECTOR) ?? boundary ?? undefined;
}

export function mediaTweetId(scope: HTMLElement | undefined): string | null {
  if (!scope) return null;
  const mediaLink = scope.querySelector<HTMLAnchorElement>(
    'a[href*="/status/"][href*="/photo/"], a[href*="/status/"][href*="/video/"]',
  );
  return mediaLink?.getAttribute('href')?.match(MEDIA_LINK_PATTERN)?.[1] ?? null;
}

function sharedScope(first: HTMLElement, second: HTMLElement): HTMLElement | undefined {
  let current: HTMLElement | null = first;
  while (current && current !== document.body) {
    if (current.contains(second)) return current;
    current = current.parentElement;
  }
  return undefined;
}

// When replies are restricted, X omits the reply link. On a permalink, the
// action bar is the compact horizontal group right below the largest media.
export function findPermalinkActionBar(tweetId: string): { actionBar: HTMLElement; scope?: HTMLElement } | null {
  const area = (node: Element) => {
    const rect = node.getBoundingClientRect();
    return rect.width * rect.height;
  };
  const mediaNode = Array.from(
    document.querySelectorAll<HTMLElement>(
      `a[href*="/status/${tweetId}/photo/"] img, video, [data-testid="videoComponent"], [data-testid="videoPlayer"]`,
    ),
  )
    .filter((node) => {
      const rect = node.getBoundingClientRect();
      return rect.width >= 180 && rect.height >= 180;
    })
    .sort((a, b) => area(b) - area(a))[0];
  if (!mediaNode) return null;

  const mediaRect = mediaNode.getBoundingClientRect();
  const actionBar = Array.from(document.querySelectorAll<HTMLElement>('[role="group"]'))
    .filter((group) => !group.querySelector('.twx-btn-wrap'))
    .map((group) => {
      const rect = group.getBoundingClientRect();
      return {
        group,
        rect,
        controls: group.querySelectorAll('button, a, [role="button"]').length,
        horizontalOverlap: Math.min(rect.right, mediaRect.right) - Math.max(rect.left, mediaRect.left),
        distance: Math.abs(rect.top - mediaRect.bottom),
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
    .sort((a, b) => a.distance - b.distance)[0]?.group;
  if (!actionBar) return null;
  return { actionBar, scope: sharedScope(mediaNode, actionBar) };
}

/** Tweet the keyboard shortcut should act on: the focused one, else the most visible one. */
export function focusedOrVisibleTweet(): HTMLElement | null {
  const active = document.activeElement;
  const focused = active instanceof Element ? active.closest<HTMLElement>(TWEET_SELECTOR) : null;
  if (focused) return focused;
  const viewportHeight = window.innerHeight;
  let best: { article: HTMLElement; visible: number } | null = null;
  for (const article of Array.from(document.querySelectorAll<HTMLElement>(TWEET_SELECTOR))) {
    if (article.parentElement?.closest(TWEET_SELECTOR)) continue;
    const rect = article.getBoundingClientRect();
    const visible = Math.min(rect.bottom, viewportHeight) - Math.max(rect.top, 0);
    if (visible > 0 && (!best || visible > best.visible)) best = { article, visible };
  }
  return best?.article ?? null;
}
