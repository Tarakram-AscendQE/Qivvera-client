/** What the scripts in this folder share. They run inside the test container, read-only, beside the test repository and never in it. Plain Node, no packages. */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const FACTS_KIND = 'qivvera.verification-evidence/1';
/** The facts of one run are stored as one text of at most this many characters. */
export const MAX_TEXT = 64_000;

const ACCOUNT = /\b\d{9,18}\b/g;
const COLOUR = /\u001b\[[0-9;]*m/g;

/** Free text for the record: no colour codes, no full account numbers (masked before it is cut), at most `max` characters. */
export function clean(value, max) {
  const text = String(value ?? '').replace(COLOUR, '').replace(ACCOUNT, n => `**** ${n.slice(-4)}`);
  return { text: text.slice(0, max), cut: text.length > max };
}

export function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

export const outDir = () => required('QIVVERA_OUT');
export const factsFile = () => join(outDir(), 'facts.json');
const problemFile = () => join(outDir(), 'problem.json');

export function writeOut(file, value) {
  mkdirSync(outDir(), { recursive: true });
  writeFileSync(file, JSON.stringify(value));
}

/** Why no evidence exists. The first reason is kept: a later step only sees that an earlier one failed. */
export function writeProblem(message) {
  if (!existsSync(problemFile())) writeOut(problemFile(), { problem: clean(message, 1500).text });
}

