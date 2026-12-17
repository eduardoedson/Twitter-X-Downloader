// Simplified copies of X's timeline markup. Only the parts the detectors rely
// on are kept: roles, data-testid, links, and geometry (data-rect).

const icon = '<svg viewBox="0 0 24 24"><path d="M0 0h24v24H0z"></path></svg>';

function actions(top: number, options: { role?: boolean; analyticsId?: string; replyLinkId?: string } = {}) {
  const role = options.role === false ? '' : ' role="group"';
  const reply = options.replyLinkId
    ? `<a href="/compose/post?in_reply_to=${options.replyLinkId}" data-rect="${top},10,40,34">${icon}</a>`
    : `<button data-rect="${top},10,40,34">${icon}<span>3</span></button>`;
  const analytics = options.analyticsId
    ? `<a href="/user/status/${options.analyticsId}/analytics" data-rect="${top},300,40,34">${icon}</a>`
    : '';
  return `
    <div class="actions"${role} data-rect="${top},0,520,34">
      ${reply}
      <button data-rect="${top},100,40,34">${icon}<span>18</span></button>
      <button data-rect="${top},200,40,34">${icon}<span>491</span></button>
      ${analytics}
      <div class="right">
        <button data-rect="${top},420,34,34">${icon}</button>
        <button data-rect="${top},460,34,34">${icon}</button>
      </div>
    </div>`;
}

export interface TweetOptions {
  id: string;
  user?: string;
  top?: number;
  /** Render the timestamp as <time> inside the permalink (older layout). */
  timeElement?: boolean;
  role?: boolean;
  analytics?: boolean;
  replyLink?: boolean;
  photo?: boolean;
  quoted?: { id: string; user: string };
}

export function tweet(options: TweetOptions): string {
  const { id, user = 'someone', top = 0 } = options;
  const stamp = options.timeElement
    ? `<a href="/${user}/status/${id}"><time datetime="2026-12-16T10:00:00.000Z">21h</time></a>`
    : `<a href="/${user}/status/${id}" data-rect="${top + 8},200,30,20"><span>21 h</span></a>`;
  const photo = options.photo
    ? `<div data-testid="tweetPhoto"><a href="/${user}/status/${id}/photo/1"><img src="https://pbs.twimg.com/media/ABC${id}?format=jpg&name=small" data-rect="${top + 60},60,500,300"></a></div>`
    : '';
  const quoted = options.quoted
    ? `<div role="link" class="quote"><a href="/${options.quoted.user}/status/${options.quoted.id}"><span>3 h</span></a><div>quoted text</div></div>`
    : '';
  return `
    <div data-testid="cellInnerDiv" data-rect="${top},0,600,500">
      <article data-testid="tweet" role="article" data-rect="${top},0,600,500">
        <div class="header"><a href="/${user}"><span>${user}</span></a> · ${stamp}
          <button aria-label="More" data-rect="${top + 8},560,30,30">${icon}</button>
        </div>
        <div data-testid="tweetText">Some text for ${id}</div>
        ${photo}
        ${quoted}
        ${actions(top + 400, {
          role: options.role,
          analyticsId: options.analytics ? id : undefined,
          replyLinkId: options.replyLink ? id : undefined,
        })}
      </article>
    </div>`;
}

export function timeline(...tweets: string[]): string {
  return `<main><section><div class="timeline">${tweets.join('')}</div></section></main>`;
}
