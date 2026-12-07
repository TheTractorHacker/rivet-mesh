// DEVELOPMENT AND TEST ONLY. This module is excluded from the packaged app (electron-builder `files` negation in
// build/electron-builder.config.js) and build/verify-package.js fails the build if this file or any of the environment-variable names
// below appears in app.asar. Every caller loads it lazily inside try/catch and only when the app is NOT packaged, so a missing module
// simply means "no hooks". Nothing here may be reachable in a release build.
import * as fs from 'fs';

/** RIVET_CONSOLE_DEV=1: allow an http://localhost Rivet origin, loopback/private Mesh hosts (the test Mesh on localhost). */
export function devLocalhost(env: NodeJS.ProcessEnv = process.env): boolean { return env.RIVET_CONSOLE_DEV === '1'; }
/** RIVET_CONSOLE_DIRECT=1: direct mode on without the machine policy. */
export function devDirect(env: NodeJS.ProcessEnv = process.env): boolean { return env.RIVET_CONSOLE_DIRECT === '1'; }

export interface PromptHook { answer: boolean; log: (kind: string, text: string) => void }
/**
 * RIVET_CONSOLE_TEST_ANSWER=allow|deny answers dialogs without UI; RIVET_CONSOLE_TEST_PROMPT_LOG=<file> appends each prompt as a JSON
 * line.
 */
export function promptHook(env: NodeJS.ProcessEnv = process.env): PromptHook | null {
  const a = env.RIVET_CONSOLE_TEST_ANSWER;
  if (a !== 'allow' && a !== 'deny') return null;
  const f = env.RIVET_CONSOLE_TEST_PROMPT_LOG;
  return { answer: a === 'allow', log: (kind, text) => { if (f) try { fs.appendFileSync(f, JSON.stringify({ kind, text }) + '\n'); } catch { /* test only */ } } };
}

/** RIVET_CONSOLE_TEST_LINK_RATE=<n>: replaces the 5-links-per-minute cap (the end-to-end suite sends many links in a minute). */
export function linkRate(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const n = Number(env.RIVET_CONSOLE_TEST_LINK_RATE); return Number.isInteger(n) && n > 0 && n <= 100000 ? n : undefined;
}

/** RIVET_CONSOLE_TEST_CLOSE=cancel|finish: answers the "file transfer still running" close prompt without UI. */
export function closeChoice(env: NodeJS.ProcessEnv = process.env): 'cancel' | 'finish' | null {
  const a = env.RIVET_CONSOLE_TEST_CLOSE; return a === 'cancel' || a === 'finish' ? a : null;
}
