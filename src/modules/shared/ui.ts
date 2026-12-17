const SVG_DOWNLOAD = `
<svg viewBox="0 0 24 24" aria-hidden="true" width="18" height="18" fill="currentColor">
  <g><path d="M12 17.59 6.7 12.3l1.4-1.42 2.9 2.9V3h2v10.78l2.9-2.9 1.4 1.42L12 17.59zM4 20h16v-2H4v2z"></path></g>
</svg>
`.trim();

const SVG_SPINNER = `
<svg viewBox="0 0 24 24" aria-hidden="true" width="18" height="18" fill="currentColor">
  <g><path d="M12 4V2a10 10 0 0 1 10 10h-2a8 8 0 0 0-8-8z"><animateTransform attributeName="transform" type="rotate" from="0 12 12" to="360 12 12" dur="0.9s" repeatCount="indefinite"/></path></g>
</svg>
`.trim();

export type ButtonState = 'idle' | 'loading' | 'ok' | 'error';

export function createDownloadButton(label = 'Download media') {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'twx-btn';
  btn.setAttribute('aria-label', label);
  btn.title = label;
  setButtonState(btn, 'idle');
  return btn;
}

// Long HLS downloads are rebuilt in memory before the file is saved, so show
// how far along they are instead of an indefinite spinner.
export function setButtonProgress(btn: HTMLButtonElement, fraction: number) {
  if (!btn.classList.contains('twx-btn--loading')) return;
  const percent = `${Math.min(99, Math.floor(fraction * 100))}%`;
  let label = btn.querySelector<HTMLSpanElement>('.twx-btn-progress');
  if (!label) {
    label = document.createElement('span');
    label.className = 'twx-btn-progress';
    btn.appendChild(label);
  }
  label.textContent = percent;
  btn.title = `Downloading… ${percent}`;
}

export function setButtonState(btn: HTMLButtonElement, state: ButtonState) {
  btn.title = btn.getAttribute('aria-label') ?? '';
  btn.classList.remove('twx-btn--loading', 'twx-btn--ok', 'twx-btn--error');
  if (state === 'loading') {
    btn.classList.add('twx-btn--loading');
    btn.innerHTML = SVG_SPINNER;
    return;
  }
  if (state === 'ok') {
    btn.classList.add('twx-btn--ok');
    btn.innerHTML = SVG_DOWNLOAD;
    return;
  }
  if (state === 'error') {
    btn.classList.add('twx-btn--error');
    btn.innerHTML = SVG_DOWNLOAD;
    return;
  }
  btn.innerHTML = SVG_DOWNLOAD;
}


export type ToastKind = 'info' | 'success' | 'error';

function toastHost(): HTMLElement {
  let host = document.querySelector<HTMLElement>('.twx-toasts');
  if (!host) {
    host = document.createElement('div');
    host.className = 'twx-toasts';
    host.setAttribute('role', 'status');
    host.setAttribute('aria-live', 'polite');
    document.body.appendChild(host);
  }
  return host;
}

/** Non-blocking message in the corner of the page, replacing alert(). */
export function showToast(message: string, kind: ToastKind = 'info', durationMs = kind === 'error' ? 8000 : 3500) {
  const toast = document.createElement('div');
  toast.className = `twx-toast twx-toast--${kind}`;

  const text = document.createElement('div');
  text.className = 'twx-toast-text';
  text.textContent = message;

  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'twx-toast-close';
  close.setAttribute('aria-label', 'Close');
  close.textContent = '×';

  toast.append(text, close);
  toastHost().appendChild(toast);

  let timer = 0;
  const dismiss = () => {
    window.clearTimeout(timer);
    toast.classList.add('twx-toast--leaving');
    window.setTimeout(() => toast.remove(), 200);
  };
  close.addEventListener('click', dismiss);
  // Keep it while the pointer is over it, so long error lists can be read.
  toast.addEventListener('mouseenter', () => window.clearTimeout(timer));
  toast.addEventListener('mouseleave', () => (timer = window.setTimeout(dismiss, 2000)));
  timer = window.setTimeout(dismiss, durationMs);
}

export interface MenuEntry {
  label: string;
  thumbnailUrl?: string;
  onSelect: () => void;
}

let openMenu: { element: HTMLElement; close: () => void } | null = null;

/** Small popover under `anchor` listing the given entries. */
export function showMenu(anchor: HTMLElement, entries: MenuEntry[]): void {
  openMenu?.close();

  const menu = document.createElement('div');
  menu.className = 'twx-menu';
  menu.setAttribute('role', 'menu');

  for (const entry of entries) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'twx-menu-item';
    item.setAttribute('role', 'menuitem');
    if (entry.thumbnailUrl) {
      const thumb = document.createElement('img');
      thumb.className = 'twx-menu-thumb';
      thumb.src = entry.thumbnailUrl;
      thumb.alt = '';
      item.appendChild(thumb);
    }
    const label = document.createElement('span');
    label.textContent = entry.label;
    item.appendChild(label);
    item.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      close();
      entry.onSelect();
    });
    menu.appendChild(item);
  }

  document.body.appendChild(menu);
  const rect = anchor.getBoundingClientRect();
  const menuRect = menu.getBoundingClientRect();
  const top = rect.bottom + 4 + menuRect.height > window.innerHeight ? rect.top - menuRect.height - 4 : rect.bottom + 4;
  const left = Math.min(Math.max(8, rect.right - menuRect.width), window.innerWidth - menuRect.width - 8);
  menu.style.top = `${Math.max(8, top)}px`;
  menu.style.left = `${left}px`;
  menu.querySelector<HTMLButtonElement>('.twx-menu-item')?.focus();

  const onPointer = (event: Event) => {
    if (!menu.contains(event.target as Node)) close();
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      close();
      anchor.focus();
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('.twx-menu-item'));
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === 'ArrowDown' ? index + 1 : index - 1;
    items[(next + items.length) % items.length]?.focus();
  };
  function close() {
    menu.remove();
    document.removeEventListener('pointerdown', onPointer, true);
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('scroll', close, true);
    if (openMenu?.element === menu) openMenu = null;
  }
  document.addEventListener('pointerdown', onPointer, true);
  document.addEventListener('keydown', onKey, true);
  window.addEventListener('scroll', close, true);
  openMenu = { element: menu, close };
}
