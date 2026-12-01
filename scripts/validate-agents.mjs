#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const ALLOWED_KEYS = new Set([
  'name', 'description', 'tools', 'disallowedTools', 'model', 'permissionMode', 'maxTurns',
  'skills', 'mcpServers', 'hooks', 'memory', 'background', 'omitClaudeMd', 'effort',
  'isolation', 'color', 'initialPrompt', 'autoCompactWindow', 'experimental',
]);
const MODEL_ALIASES = new Set(['sonnet', 'opus', 'haiku', 'fable', 'inherit']);

function unquote(value) {
  const v = value.trim();
  if (v.length >= 2 && (v[0] === '"' || v[0] === "'") && v[v.length - 1] === v[0]) return v.slice(1, -1);
  return v;
}

// Minimal parser: flat `key: value`, inline lists, block lists, block scalars (| and >).
// Nested mappings (hooks, mcpServers) are kept as raw text; only their key is validated.
export function parseFrontMatter(source) {
  const text = source.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  const lines = text.split('\n');
  if (lines[0].trim() !== '---') return { error: 'missing YAML front matter (file must start with ---)' };
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === '---');
  if (end === -1) return { error: 'front matter is not closed with ---' };

  const data = {};
  const duplicates = [];
  const fm = lines.slice(1, end);
  for (let i = 0; i < fm.length; i++) {
    const line = fm[i];
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const m = line.match(/^([A-Za-z_][\w-]*)\s*:\s*(.*)$/);
    if (!m) return { error: `cannot parse front matter line: ${line.trim()}` };
    const [, key, rest] = m;
    let value = rest.trim();
    const following = [];
    while (i + 1 < fm.length && (/^\s+\S/.test(fm[i + 1]) || /^\s*$/.test(fm[i + 1]) || /^-\s/.test(fm[i + 1]))) {
      following.push(fm[++i]);
    }
    while (following.length && !following[following.length - 1].trim()) following.pop();

    if (/^[|>][+-]?$/.test(value)) {
      value = following.map((l) => l.trim()).join(value[0] === '|' ? '\n' : ' ').trim();
    } else if (value === '') {
      const items = following.map((l) => l.match(/^\s*-\s+(.*)$/));
      if (following.length && items.every(Boolean)) value = items.map((x) => unquote(x[1]));
      else if (following.length) value = { raw: following.join('\n') };
    } else if (value.startsWith('[') && value.endsWith(']')) {
      value = value.slice(1, -1).split(',').map((s) => unquote(s)).filter(Boolean);
    } else {
      value = unquote(value);
    }
    if (key in data) duplicates.push(key);
    data[key] = value;
  }
  return { data, body: lines.slice(end + 1).join('\n'), duplicates };
}

export function validateAgentSource(source) {
  const problems = [];
  const parsed = parseFrontMatter(source);
  if (parsed.error) return { problems: [parsed.error] };
  const { data, body, duplicates } = parsed;

  for (const key of duplicates) problems.push(`duplicate key "${key}"`);
  for (const key of Object.keys(data)) {
    if (!ALLOWED_KEYS.has(key)) problems.push(`unknown key "${key}" (Claude Code ignores it silently)`);
  }
  for (const key of ['name', 'description']) {
    if (typeof data[key] !== 'string' || !data[key].trim()) problems.push(`"${key}" is required and must be a non-empty string`);
  }
  if (typeof data.name === 'string' && data.name && !/^[a-z][a-z0-9-]*$/.test(data.name)) {
    problems.push(`"name" must match ^[a-z][a-z0-9-]*$ (got "${data.name}")`);
  }
  if ('model' in data) {
    const model = data.model;
    if (typeof model !== 'string' || !(MODEL_ALIASES.has(model) || /^claude-[A-Za-z0-9._\-[\]]+$/.test(model))) {
      problems.push(`"model" must be one of ${[...MODEL_ALIASES].join(', ')} or a full model id (claude-...)`);
    }
  }
  if (!body.trim()) problems.push('body after the front matter is empty');
  return { problems, name: typeof data.name === 'string' ? data.name : undefined };
}

function listMarkdown(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listMarkdown(full));
    else if (entry.isFile() && entry.name.endsWith('.md')) out.push(full);
  }
  return out.sort();
}

export function validateAgents(dir) {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return { found: 0, problems: [] };
  const files = listMarkdown(dir);
  const problems = [];
  const seen = new Map();
  for (const file of files) {
    const rel = path.relative(process.cwd(), file) || file;
    const shown = rel.split(path.sep).join('/');
    const result = validateAgentSource(fs.readFileSync(file, 'utf8'));
    for (const message of result.problems) problems.push(`${shown}: ${message}`);
    if (result.name) {
      if (seen.has(result.name)) problems.push(`${shown}: duplicate agent name "${result.name}" (also in ${seen.get(result.name)})`);
      else seen.set(result.name, shown);
    }
  }
  return { found: files.length, problems };
}

function main(argv) {
  const dir = path.resolve(argv[0] ?? path.join('template', 'agents'));
  const { found, problems } = validateAgents(dir);
  if (found === 0) {
    console.log('no agents found');
    return 0;
  }
  if (problems.length) {
    for (const p of problems) console.error(p);
    return 1;
  }
  console.log(`${found} agent file(s) valid`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}
