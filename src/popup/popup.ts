import { clearHistory, historySize } from '../modules/shared/history';
import { t, translateDocument } from '../modules/shared/i18n';
import { DEFAULT_SETTINGS, loadSettings, saveSettings, type Settings } from '../modules/shared/settings';
import { filenameForTweet } from '../modules/twitter/parser';

const form = document.getElementById('settings') as HTMLFormElement;
const status = document.getElementById('status') as HTMLSpanElement;
const preview = document.getElementById('filename-preview') as HTMLElement;
const historyCount = document.getElementById('history-count') as HTMLElement;
const shortcut = document.getElementById('shortcut') as HTMLElement;
let statusTimer = 0;

document.documentElement.lang = chrome.i18n.getUILanguage();
translateDocument();
(document.getElementById('version') as HTMLElement).textContent = `v${chrome.runtime.getManifest().version}`;

function fill(settings: Settings): void {
  for (const [key, value] of Object.entries(settings)) {
    const field = form.elements.namedItem(key);
    if (field instanceof HTMLInputElement && field.type === 'checkbox') field.checked = !!value;
    else if (field instanceof HTMLInputElement || field instanceof HTMLSelectElement) field.value = String(value);
  }
  updatePreview();
}

function read(field: HTMLInputElement | HTMLSelectElement): Partial<Settings> {
  const value = field instanceof HTMLInputElement && field.type === 'checkbox' ? field.checked : field.value;
  return { [field.name]: value } as Partial<Settings>;
}

function showSaved(): void {
  status.textContent = t('saved');
  window.clearTimeout(statusTimer);
  statusTimer = window.setTimeout(() => (status.textContent = ''), 1500);
}

// Example name for a two-photo tweet, so the template's effect is visible.
function updatePreview(): void {
  const template = (form.elements.namedItem('filenameTemplate') as HTMLInputElement).value || DEFAULT_SETTINGS.filenameTemplate;
  const folder = (form.elements.namedItem('subfolder') as HTMLInputElement).value.trim();
  const example = filenameForTweet(
    { username: 'jack', tweetId: '20', createdAt: '2006-03-21T20:50:14Z', text: 'just setting up my twttr' },
    { type: 'photo', bestUrl: 'https://pbs.twimg.com/media/example?format=jpg' },
    0,
    2,
    template,
  );
  preview.textContent = `→ ${folder ? `${folder.replace(/[\\/]+$/, '')}/` : ''}${example}`;
}

async function updateHistoryCount(): Promise<void> {
  historyCount.textContent = t('historyCount', String(await historySize()));
}

function updateShortcut(): void {
  chrome.commands.getAll((commands) => {
    const command = commands.find((entry) => entry.name === 'download-tweet');
    shortcut.textContent = command?.shortcut || t('shortcutNone');
  });
}

form.addEventListener('input', (event) => {
  if (event.target instanceof HTMLInputElement && event.target.type === 'text') updatePreview();
});

form.addEventListener('change', (event) => {
  const field = event.target;
  if (!(field instanceof HTMLInputElement || field instanceof HTMLSelectElement) || !field.name) return;
  void saveSettings(read(field)).then(showSaved);
});

document.getElementById('reset')!.addEventListener('click', () => {
  fill(DEFAULT_SETTINGS);
  void saveSettings(DEFAULT_SETTINGS).then(showSaved);
});

document.getElementById('clear-history')!.addEventListener('click', () => {
  void clearHistory().then(updateHistoryCount);
});

// Shortcuts can only be changed on the browser's own page.
document.getElementById('change-shortcut')!.addEventListener('click', () => {
  void chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
});

void loadSettings().then(fill);
void updateHistoryCount();
updateShortcut();
