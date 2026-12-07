export interface RivetConsoleLabels {
  title?: string; message?: string; retryMessage?: string; retryMessageReuse?: string;
  download?: string; fallback?: string; retry?: string; close?: string;
  retrying?: string; retryFailed?: string; readyMessage?: string; openNow?: string;
  unsupportedTitle?: string; unsupportedMessage?: string;
}
export interface RivetConsoleError { code: 'invalid-link' | 'busy' | 'navigation-failed' | 'retry-failed'; message: string }
export interface RivetConsoleNotInstalled { reason: 'timeout' | 'unsupported-platform' }
export interface RivetConsoleLaunchOptions {
  /** https URL (or same-origin relative path) of the installer. Must NOT contain the one-time code. */
  downloadUrl?: string;
  /** https URL (or same-origin relative path) of the in-browser alternative. Must NOT contain the code. */
  fallbackUrl?: string;
  /** 200..30000, default 2500 */
  timeoutMs?: number;
  /** Element to put the prompt in (same document). Default document.body */
  container?: HTMLElement;
  onOpened?: () => void;
  onNotInstalled?: (info: RivetConsoleNotInstalled) => void;
  onError?: (err: RivetConsoleError) => void;
  /** Prefetched fresh link, called synchronously inside the Try again click and navigated there (keeps user activation). Return nothing if none is ready. */
  nextLink?: () => string | void | undefined;
  /** Called when "Try again" is clicked (after nextLink). A string is navigated synchronously inside the click. A Promise is NOT navigated silently: the user gets an "Open Rivet Console" button (fresh gesture); it times out after 10 s (onError retry-failed, dialog with Close stays). Nothing returned reuses the original link. */
  onRetry?: () => string | Promise<string> | void;
  labels?: RivetConsoleLabels;
}
export interface RivetConsoleLaunchHandle { cancel(): void }
export interface RivetConsoleApi {
  launch(url: string, options?: RivetConsoleLaunchOptions): RivetConsoleLaunchHandle;
  validateLink(url: string): boolean;
  readonly version: string;
}
declare global { interface Window { RivetConsole: RivetConsoleApi } }
declare const RivetConsole: RivetConsoleApi;
export default RivetConsole;
