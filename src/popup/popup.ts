import { DEFAULT_SETTINGS, loadSettings, saveSettings, type Settings } from '../modules/shared/settings';

const form = document.getElementById('settings') as HTMLFormElement;
const status = document.getElementById('status') as HTMLSpanElement;
const reset = document.getElementById('reset') as HTMLButtonElement;
let statusTimer = 0;

function fill(settings: Settings): void {
  for (const [key, value] of Object.entries(settings)) {
    const field = form.elements.namedItem(key);
    if (field instanceof HTMLInputElement && field.type === 'checkbox') field.checked = !!value;
    else if (field instanceof HTMLInputElement || field instanceof HTMLSelectElement) field.value = String(value);
  }
}

function read(field: HTMLInputElement | HTMLSelectElement): Partial<Settings> {
  const value = field instanceof HTMLInputElement && field.type === 'checkbox' ? field.checked : field.value;
  return { [field.name]: value } as Partial<Settings>;
}

function showSaved(): void {
  status.textContent = 'Saved';
  window.clearTimeout(statusTimer);
  statusTimer = window.setTimeout(() => (status.textContent = ''), 1500);
}

form.addEventListener('change', (event) => {
  const field = event.target;
  if (!(field instanceof HTMLInputElement || field instanceof HTMLSelectElement) || !field.name) return;
  void saveSettings(read(field)).then(showSaved);
});

reset.addEventListener('click', () => {
  fill(DEFAULT_SETTINGS);
  void saveSettings(DEFAULT_SETTINGS).then(showSaved);
});

void loadSettings().then(fill);
