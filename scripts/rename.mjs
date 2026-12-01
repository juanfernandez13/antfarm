#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SKIP_DIRS = new Set(['.git', 'node_modules', 'prototypes', 'spike', 'examples']);
const SKIP_FILES = new Set(['CHANGELOG.md']);

export function validateName(name) {
  if (typeof name !== 'string' || !/^[a-z][a-z0-9-]{1,39}$/.test(name)) {
    return 'name must be 2-40 characters: lowercase letters, digits and hyphens, starting with a letter';
  }
  return null;
}

export function deriveForms(name) {
  return {
    lower: name,
    display: name
      .split('-')
      .filter(Boolean)
      .map((part) => part[0].toUpperCase() + part.slice(1))
      .join(''),
    upper: name.replace(/-/g, '_').toUpperCase(),
  };
}

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// One pass over all three forms, so a replacement can never be re-replaced
// (matters when the new name contains the old one).
export function replaceText(text, oldName, newName) {
  const from = deriveForms(oldName);
  const to = deriveForms(newName);
  const map = new Map([
    [from.lower, to.lower],
    [from.display, to.display],
    [from.upper, to.upper],
  ]);
  const re = new RegExp([...map.keys()].map(escapeRegExp).join('|'), 'g');
  let count = 0;
  const result = text.replace(re, (m) => {
    count++;
    return map.get(m);
  });
  return { text: result, count };
}

export function readCurrentName(root) {
  const source = fs.readFileSync(path.join(root, 'src', 'name.mjs'), 'utf8');
  const match = source.match(/export const NAME = '([^']+)'/);
  if (!match) throw new Error('could not read NAME from src/name.mjs');
  return match[1];
}

function isBinary(buffer) {
  return buffer.subarray(0, 8000).includes(0);
}

function walk(dir, root, files, dirs) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      dirs.push(full);
      walk(full, root, files, dirs);
    } else if (entry.isFile()) {
      files.push(full);
    }
  }
}

export function runRename({ root, newName, dryRun = false }) {
  const problem = validateName(newName);
  if (problem) throw new Error(problem);
  const oldName = readCurrentName(root);
  if (oldName === newName) throw new Error(`the name is already "${newName}"`);

  const files = [];
  const dirs = [];
  walk(root, root, files, dirs);

  const summary = { oldName, newName, dryRun, filesChanged: 0, replacements: 0, pathsRenamed: 0, changed: [], renamed: [] };

  for (const file of files) {
    if (SKIP_FILES.has(path.basename(file))) continue;
    const buffer = fs.readFileSync(file);
    if (isBinary(buffer)) continue;
    const { text, count } = replaceText(buffer.toString('utf8'), oldName, newName);
    if (count === 0) continue;
    summary.filesChanged++;
    summary.replacements += count;
    summary.changed.push(path.relative(root, file));
    if (!dryRun) fs.writeFileSync(file, text);
  }

  // Deepest paths first so renaming a directory never invalidates a pending path.
  const depth = (p) => p.split(path.sep).length;
  const paths = [...files.filter((f) => !SKIP_FILES.has(path.basename(f))), ...dirs].sort((a, b) => depth(b) - depth(a));
  for (const p of paths) {
    const base = path.basename(p);
    const { text: newBase, count } = replaceText(base, oldName, newName);
    if (count === 0) continue;
    const target = path.join(path.dirname(p), newBase);
    summary.pathsRenamed++;
    summary.renamed.push(`${path.relative(root, p)} -> ${path.relative(root, target)}`);
    if (!dryRun) fs.renameSync(p, target);
  }

  return summary;
}

function main(argv) {
  const dryRun = argv.includes('--dry-run');
  const newName = argv.find((a) => !a.startsWith('--'));
  const problem = newName === undefined ? 'usage: node scripts/rename.mjs <new-name> [--dry-run]' : validateName(newName);
  if (problem) {
    console.error(problem);
    return 1;
  }
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  let summary;
  try {
    summary = runRename({ root, newName, dryRun });
  } catch (err) {
    console.error(err.message);
    return 1;
  }
  const prefix = dryRun ? '[dry run] would change' : 'changed';
  for (const f of summary.changed) console.log(`${prefix}: ${f}`);
  for (const r of summary.renamed) console.log(`${dryRun ? '[dry run] would rename' : 'renamed'}: ${r}`);
  console.log(
    `${summary.oldName} -> ${summary.newName}: ${summary.filesChanged} files changed, ` +
      `${summary.replacements} replacements, ${summary.pathsRenamed} paths renamed${dryRun ? ' (dry run, nothing written)' : ''}`,
  );
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}
