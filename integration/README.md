# Rivet Console launch snippet

A small browser script for the Rivet web pages (RivetIT, RivetMSP). When a technician clicks **Connect**, it opens the installed Rivet Console. If the app is not installed it shows a clear **Download Rivet Console** prompt with an **Open in browser instead** option, like Splashtop does.

- No dependencies, one file (`rivet-console-launch.js`, about 300 lines), ES2017, one global: `RivetConsole`.
- Strict-CSP friendly: no inline script, no inline event handlers, no `innerHTML`, styles are set through the CSSOM (no `<style>` tag, no `style=` attribute).
- Optional: if an edition does not include it, nothing changes.

## Add it to a page

```html
<script src="/static/rivet-console-launch.js"
        integrity="sha384-REPLACE_WITH_YOUR_HASH"
        crossorigin="anonymous"></script>
```

Serve it from your own origin (preferred; then `script-src 'self'` is enough). Compute the SRI hash of the exact file you ship:

```
openssl dgst -sha384 -binary rivet-console-launch.js | openssl base64 -A   # prefix with sha384-
```

Pin the file per release and update the hash whenever you update the file. Do not load it from a third-party CDN.

## API

```js
const handle = RivetConsole.launch(url, options);   // call it directly inside the click handler
handle.cancel();                                    // stop watching, remove the prompt, no callbacks
RivetConsole.validateLink(url);                     // boolean, same check launch() uses
```

`url` is validated against a strict **subset** of the link shape in [`docs/design/rivet-console-contract.md`](../docs/design/rivet-console-contract.md), not the contract exactly: `rivetconsole://connect?v=1&origin=<percent-encoded https origin>&code=<base64url, 43-86 chars>`, only those three parameters, each once, at most 512 characters, printable ASCII only, lowercase scheme only, origin host a DNS name (no IPv6 literal), optional port 1-65535 without leading zeros. A link the contract allows but this subset does not is rejected (fail closed). Anything else calls `onError({code:'invalid-link'})` and **nothing is navigated** (never `javascript:`, `data:`, `file:` or another scheme or host).

| Option | Meaning |
|---|---|
| `downloadUrl` | https URL (or same-origin relative path) of the installer. Ignored if not https or same-origin. Must not contain the code. |
| `fallbackUrl` | https URL or same-origin path of the browser alternative. Same rules. Link is hidden if absent. |
| `timeoutMs` | How long to wait for a sign that the app took over. 200..30000, default 2500. |
| `container` | Element (same document) that receives the prompt. Default `document.body`. |
| `onOpened()` | The browser or OS reacted (prompt, focus change, app window). |
| `onNotInstalled({reason})` | `'timeout'` (no reaction) or `'unsupported-platform'` (not Windows). |
| `onError({code,message})` | `invalid-link`, `busy`, `navigation-failed`, `retry-failed`. Never contains the link. |
| `nextLink()` | Optional provider of a link you **prefetched before the click**. Called synchronously inside the **Try again** click; if it returns a valid link string, that link is navigated right there, inside the user gesture. Return nothing if none is ready. |
| `onRetry()` | Called when the user clicks **Try again** (after `nextLink`). Return a fresh link **synchronously** (string) to navigate inside the click. Return a Promise and the snippet will **not** navigate silently: it shows "Getting a new link..." and then an **Open Rivet Console** button; the user's click on it navigates (a fresh gesture). Nothing returned reuses the old link. The Promise has 10 s: on timeout or rejection (`retry-failed`) or an invalid link (`invalid-link`) the dialog stays, now showing an error and **Close**, the slot is freed and `onError` fires. |
| `labels` | Override texts: `title, message, retryMessage, retryMessageReuse, download, fallback, retry, close, retrying, retryFailed, readyMessage, openNow, unsupportedTitle, unsupportedMessage` (strings, 1-300 chars, shown as plain text). |

One launch runs at a time; a second call while one is running gets `onError({code:'busy'})` and does not navigate. Types are in `rivet-console-launch.d.ts`.

### Minting links

The one-time code is valid 60 seconds and single use. Because of that, **Try again** should get a new link. Browsers (Chrome and Edge in particular) only launch an external protocol with recent user activation, so the navigation must happen synchronously inside a click. Therefore: **prefetch** the next link and offer it through `nextLink`, or return a link synchronously from `onRetry`. If you only have an asynchronous `onRetry` (a Promise), the snippet does not navigate when the Promise settles; it shows an **Open Rivet Console** button and navigates in that button's click. Without `nextLink`/`onRetry` the same link is reused, which only works if it was never redeemed, and the prompt tells the user to click Connect again if that fails. The same rule applies to the first launch: mint the link before the click; an `await` before `launch()` can lose the user activation. This is based on documented browser behaviour and was not verified in a real browser here.

## How detection works

Browsers cannot tell whether a protocol handler exists. The snippet navigates to the link synchronously in the click, then watches for any sign the page lost the user's attention: `window` `blur` (not element blurs), `visibilitychange` to hidden, `pagehide`, or the document having lost focus at the timeout. Any of them before the timeout means "opened". Nothing means "not installed" and the prompt appears. Signals that arrive in the 2 seconds after the prompt appeared (slow launch) still resolve as opened and remove the prompt, but only until the user first touches the prompt (pointer or key): after that the watchers are detached, so clicking **Download** or **Open in browser** (whose new tab hides or blurs the page) is never reported as opened.

Navigation method: `window.location.href` in the click, not a hidden iframe. Reasons: current Chromium, Firefox and Safari all treat both the same for custom protocols; an iframe adds DOM, is blocked by `frame-src`/`child-src` CSP and by sandboxed contexts, and its only historical benefit (old Firefox showing an error page in the tab) no longer applies. No `window.open`, so popup blockers are not involved.

| Browser | Expected behaviour (from documented browser behaviour; not tested here) |
|---|---|
| Chrome / Edge on Windows | Shows "Open Rivet Console?" and blurs the page. Counted as opened even if the user then cancels (the page cannot know). With "Always allow" the app takes focus: opened. |
| Firefox on Windows | Shows its own application dialog or opens the app, page blurs: opened. If no handler exists, nothing visible happens: prompt after the timeout. |
| Safari / any macOS, Linux, iOS, Android | Not supported (console is Windows only). No navigation is attempted; the prompt says Rivet Console needs Windows and offers only the browser fallback. |

False positives (user switches window within the timeout) show nothing wrong; false negatives (app opens without any focus change) show the prompt, which has **Try again** and **Close**.

## Content-Security-Policy notes

- `script-src 'self'` (or a nonce) is enough; no `'unsafe-inline'` needed.
- Styles use `element.style.setProperty`, which `style-src` does not block. No `<style>` is injected.
- Do not add `frame-src` rules for this; no iframe is used. CSP `navigate-to` is not widely implemented; if you use it, allow `rivetconsole:`.
- Download and fallback links open with `target=_blank rel="noopener noreferrer" referrerpolicy=no-referrer`. Keep the code out of both URLs and out of any page URL.

## Console download URL setting

In Rivet's "Console download URL" setting put the installer link, normally `https://github.com/TheTractorHacker/rivet-mesh/releases/latest/download/Rivet-Console-Setup.exe` (points at the newest non-pre-release; before the first final release use the pre-release page, see `docs/RELEASING.md`). It is passed as `downloadUrl`. The installer is not yet code-signed, so say "Windows may show a SmartScreen warning" in your `labels.message` if you want.

## Accessibility

The prompt is `role="dialog" aria-modal="true"` with `aria-labelledby`/`aria-describedby`; focus moves to the first action, Tab/Shift+Tab are trapped inside, the dialog itself is focusable (a click on the backdrop returns focus to it), the rest of the page is marked `inert` and `aria-hidden` while it is open (and restored afterwards), element ids are generated per prompt, **Esc** or **Close** dismisses it and focus returns to the element that had it (your Connect button). It uses system fonts, follows `prefers-color-scheme` at the time it opens, and every action is a real `<a>` or `<button>`. Supply translated `labels` for other languages.

## Limitations

- Inside an iframe the snippet watches the **iframe's** window only, and a sandboxed iframe needs `allow-top-navigation-to-custom-protocols` (or user activation plus `allow-popups`-style permissions) for the browser to launch a protocol at all. Prefer calling it from the top-level page.
- The check is a heuristic by nature (see above).
- Real protocol-handler behaviour on Windows browsers has not been tested; see the test section.

## Tests

```
cd integration && npm ci && npm test
```

Plain node plus jsdom 26.1.0 (dev dependency only). Covers blur, visibility, pagehide and timeout paths, hostile link and URL corpora, XSS through labels, listener and timer cleanup, double launch, `cancel()`, keyboard handling and platform short-circuit. jsdom cannot show a real protocol prompt, so most paths use an injected navigate hook; one test runs the real `window.location.href` assignment and checks that jsdom reports the navigation attempt. Not covered by any test: whether a real browser blocks an external-protocol navigation without user activation, real blur/visibility sequences when a protocol prompt or a new tab opens, real `inert` focus behaviour, and real Windows protocol handlers. `example.html` is a manual page to try in a real browser (serve the folder with any static server).
