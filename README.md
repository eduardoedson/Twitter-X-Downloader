# Twitter/X Downloader

A Chrome extension that adds a download button to tweet action bars, letting you save photos, GIFs, and videos from X/Twitter in one click.

## Features

- One-click download for tweet media (single or multiple items), in the feed, on tweet pages and in the full-screen media viewer
- **Shift+click or right-click** the button to choose a single photo/video, or a video's cover image
- Right-click menu entry ("Download media from this tweet") on images, videos and tweets
- Keyboard shortcut (default `Alt+Shift+D`) for the selected tweet (J/K) or the most visible one
- Options (popup or the extension's Options page):
  - show the button on all tweets or only on tweets with media
  - photo quality (original, 4096, large, medium) and video quality (best, medium, smallest)
  - file name template: `{username}` `{tweetId}` `{n}` `{type}` `{date}` `{tweetDate}` `{text}`
  - subfolder inside Downloads and "ask where to save"
  - download history: already downloaded tweets keep a purple button
  - error messages and debug logs on/off
- HLS-only videos are rebuilt into MP4 in an offscreen document and saved through `chrome.downloads`
- Non-blocking notifications instead of `alert()`
- English and Portuguese (Brazil and Portugal) interface, following the browser language
- Works on `x.com` and `twitter.com`

## How it works

1. `src/content/inject.ts` runs in `world: MAIN` and captures GraphQL responses from X.
2. `src/modules/twitter/parser.ts` extracts media entries from tweet payloads.
3. `src/modules/twitter/detect.ts` finds tweets, action bars and tweet IDs in the page; `dom-media.ts` reads media from the rendered tweet when the API data is missing.
4. `src/modules/twitter/content.ts` injects the buttons, resolves the media (API cache → syndication endpoint → DOM) and starts downloads.
5. `src/background/index.ts` saves files with `chrome.downloads`, runs the offscreen HLS builder (`src/offscreen/`), the context menu and the keyboard shortcut.

## Install (developer mode)

Requirements: Node.js 18+ and npm.

```bash
npm install
npm run build
```

Then in Chrome:

1. Open `chrome://extensions`
2. Enable **Developer mode**
3. Click **Load unpacked** and select `dist/`
4. Open `x.com` or `twitter.com` and click the download button on a tweet with media

## Development

```bash
npm run dev
npm run typecheck
npm test        # vitest + jsdom: parser, HLS selection and DOM detection
npm run build
```

## Project structure

```
public/_locales/          # en, pt_BR, pt_PT strings
src/
├── manifest.json
├── background/index.ts
├── content/
│   ├── inject.ts
│   ├── index.ts
│   └── content.css
├── modules/
│   ├── shared/           # downloads, settings, history, i18n, UI (button, toast, menu)
│   └── twitter/
│       ├── constants.ts
│       ├── content.ts
│       ├── detect.ts
│       ├── dom-media.ts
│       ├── hls.ts
│       └── parser.ts
├── offscreen/            # HLS -> MP4 builder
└── popup/                # popup and options page
tests/                    # vitest suites and simplified X markup fixtures
```
