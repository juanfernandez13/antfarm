// Installer: copies the team, the runtime and the hooks into a project, and removes them again.
//
//   node src/init.mjs [--project <dir>] [--upgrade] [--uninstall] [--skills ask|list|skip] [--dry-run] [--source <dir>]
//
// Importable: install(), upgrade() and uninstall() take { projectDir, sourceDir, ... } and need no child process.
// Zero npm dependencies. Plain text output.
//
// Claude Code documentation this file relies on (https://code.claude.com/docs/en/hooks, checked 2026-11-30):
//  - settings.json holds `hooks: { <Event>: [ { matcher?, hooks: [ <handler> ] } ] }`.
//  - Events without matcher support (UserPromptSubmit, PostToolBatch, Stop) always fire; for the others an omitted
//    matcher matches everything. Init writes no matcher at all.
//  - A command handler with `args` is "exec form": `command` is spawned directly with `args`, "no shell involved", so
//    each argument is one argument exactly as written. Which shell Claude Code uses (Git Bash, or PowerShell on Windows
//    without Git Bash) therefore does not matter. On Windows exec form needs `command` to resolve to a real executable;
//    `node` does.
//  - `${CLAUDE_PROJECT_DIR}` is substituted "into `command` and into each `args` element" and the variable is also
//    exported to the hook process. "Set `args` whenever the hook references a path placeholder."
//  - `timeout` is in seconds (default 600 for command hooks).
// From https://code.claude.com/docs/en/statusline: `statusLine: { type: "command", command, refreshInterval?, padding? }`,
//  `refreshInterval` in seconds, minimum 1. The documented form is a shell command string (no `args`), so the
//  statusline entry is shell form, with the path in double quotes and forward slashes.
// Not confirmed by the docs: that `${CLAUDE_PROJECT_DIR}` is substituted inside `statusLine.command`.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DISPLAY_NAME, NAME, STATE_DIR } from './name.mjs';

export const MANIFEST_NAME = 'install.json';
export const MIN_NODE_MAJOR = 18;

/** Hook events init registers, with their timeouts in seconds. */
export const HOOK_EVENTS = [
  ['SessionStart', 5],
  ['UserPromptSubmit', 5],
  ['SubagentStart', 5],
  ['PreToolUse', 600],
  ['PostToolUse', 5],
  ['PostToolBatch', 5],
  ['SubagentStop', 10],
  ['Stop', 10],
  ['PermissionRequest', 5],
  ['Notification', 5],
  ['PreCompact', 5],
  ['PostCompact', 5],
];

/** Top-level entries of src/ that make up the installed runtime (init.mjs itself included). */
const RUNTIME_ENTRIES = ['name.mjs', 'frontmatter.mjs', 'hook.mjs', 'cli.mjs', 'statusline.mjs', 'init.mjs', 'server', 'panel'];

const GITIGNORE_LINES = [`# ${DISPLAY_NAME} runtime state (the flow and the mode prompts are tracked)`, `${STATE_DIR}/*`, `!${STATE_DIR}/flow.json`, `!${STATE_DIR}/modes/`];

/**
 * Referenced third-party skills (docs/spec.md section 5.2). Never copied by init: the skill's own installer runs, after
 * an explicit yes, with the project as working directory.
 * The install commands are the ones each repository's README documented on 2026-11-30. They can change: `--skills list`
 * shows the command before anything runs, so the human can check it against the source.
 */
export const THIRD_PARTY_SKILLS = [
  {
    id: 'mattpocock/skills',
    source: 'https://github.com/mattpocock/skills',
    licence: 'MIT',
    usedBy: ['interrogator', 'keeper', 'architect', 'prototyper', 'builder'],
    command: 'claude plugin install mattpocock-skills@claude-plugins-official',
    runs: 'Installs a Claude Code plugin of plain prompt files (no scripts) from the official marketplace; fetching it uses the network. Some of its skills write a report outside the project or open issues on a tracker.',
  },
  {
    id: 'pbakaus/impeccable',
    source: 'https://github.com/pbakaus/impeccable',
    licence: 'Apache-2.0',
    usedBy: ['designer'],
    command: 'npx impeccable install',
    runs: 'WARNING: ships a native binary, plugin hooks, network calls and telemetry that is on by default. Optional.',
  },
  {
    id: 'DietrichGebert/ponytail',
    source: 'https://github.com/DietrichGebert/ponytail',
    licence: 'MIT',
    usedBy: ['builder'],
    command: 'npx skills add DietrichGebert/ponytail',
    runs: 'Skill-only install: plain prompt files. Its plugin form adds its own hooks on SessionStart, SubagentStart and UserPromptSubmit; do not choose that form.',
  },
  {
    id: 'cloudflare/security-audit-skill',
    source: 'https://github.com/cloudflare/security-audit-skill',
    licence: 'MIT',
    usedBy: ['reviewer'],
    command: 'npx skills add https://github.com/cloudflare/security-audit-skill --skill security-audit',
    runs: 'Prompt files plus two zero-dependency Node validators the agent runs; fetching them uses the network. The output path is fixed by the reviewer prompt, not by the skill.',
  },
];

export class InitError extends Error {}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const posix = (p) => p.split(path.sep).join('/');
const deepEqual = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// ---------------------------------------------------------------------------------------------------------------
// Source and plan

function listFiles(dir, base = dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full, base));
    else if (entry.isFile()) out.push(posix(path.relative(base, full)));
  }
  return out;
}

/** What a source checkout offers. Throws InitError when sourceDir is not a checkout with a template. */
export function readSource(sourceDir) {
  const tpl = path.join(sourceDir, 'template');
  const src = path.join(sourceDir, 'src');
  if (!fs.existsSync(path.join(tpl, 'agents')) || !fs.existsSync(path.join(src, 'name.mjs'))) {
    throw new InitError(
      `${sourceDir} has no template/ and src/. Run the installer from the ${DISPLAY_NAME} plugin or checkout, ` +
        `or pass --source <dir> (a project's installed copy has no template).`,
    );
  }
  const read = (rel) => fs.readFileSync(path.join(sourceDir, rel));
  const agents = fs
    .readdirSync(path.join(tpl, 'agents'))
    .filter((f) => f.endsWith('.md'))
    .sort()
    .map((f) => ({ path: `.claude/agents/${NAME}/${f}`, content: read(`template/agents/${f}`), kind: 'agent' }));
  const skills = [];
  const skillsDir = path.join(tpl, 'skills');
  if (fs.existsSync(skillsDir)) {
    for (const d of fs.readdirSync(skillsDir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (d.isDirectory() && fs.existsSync(path.join(skillsDir, d.name, 'SKILL.md'))) {
        skills.push({ path: `.claude/skills/${d.name}/SKILL.md`, content: read(`template/skills/${d.name}/SKILL.md`), kind: 'skill' });
      }
    }
  }
  const runtime = [];
  for (const entry of RUNTIME_ENTRIES) {
    const full = path.join(src, entry);
    if (!fs.existsSync(full)) continue;
    const rels = fs.statSync(full).isDirectory() ? listFiles(full, src) : [entry];
    for (const r of rels) runtime.push({ path: `.claude/${NAME}/${r}`, content: read(`src/${r}`), kind: 'runtime' });
  }
  const state = [];
  if (fs.existsSync(path.join(tpl, 'flow.json'))) state.push({ path: `${STATE_DIR}/flow.json`, content: read('template/flow.json') });
  const modesDir = path.join(tpl, 'modes');
  if (fs.existsSync(modesDir)) {
    for (const f of fs.readdirSync(modesDir).filter((x) => x.endsWith('.md')).sort()) state.push({ path: `${STATE_DIR}/modes/${f}`, content: read(`template/modes/${f}`) });
  }
  let version = '0.0.0';
  try {
    version = JSON.parse(read('package.json').toString('utf8')).version || version;
  } catch {
    // keep the default
  }
  return { agents, skills, runtime, state, version };
}

/** The hook handler init writes for an event. */
export function hookHandler(event, timeout) {
  return { type: 'command', command: 'node', args: [`\${CLAUDE_PROJECT_DIR}/.claude/${NAME}/hook.mjs`, event], timeout };
}

/** True for a handler that runs our installed hook script for this event (whatever its timeout). */
function isOurHandler(h, event) {
  return isObject(h) && h.command === 'node' && Array.isArray(h.args) && h.args.length === 2 && h.args[1] === event && /^\$\{CLAUDE_PROJECT_DIR\}\/\.claude\/[^/]+\/hook\.mjs$/.test(String(h.args[0])) && h.args[0].endsWith(`/.claude/${NAME}/hook.mjs`);
}

export function statusLineValue() {
  return { type: 'command', command: `node "\${CLAUDE_PROJECT_DIR}/.claude/${NAME}/statusline.mjs"`, refreshInterval: 2 };
}

export function statusLineSnippet() {
  return [
    `A statusLine already exists in settings.json, so ${DISPLAY_NAME} left it alone. To show the ${DISPLAY_NAME} status as well,`,
    'call it from your own status line script: pass it the same JSON on stdin and print its output next to yours, e.g.',
    `  node "$CLAUDE_PROJECT_DIR/.claude/${NAME}/statusline.mjs" <<< "$input"`,
    `where $input holds the JSON your script received on stdin.`,
  ].join('\n');
}

// ---------------------------------------------------------------------------------------------------------------
// settings.json

function detectIndent(text) {
  const m = /^([ \t]+)"/m.exec(text);
  return m ? m[1] : 2;
}

function serializeSettings(obj, like) {
  const crlf = /\r\n/.test(like);
  let text = JSON.stringify(obj, null, detectIndent(like));
  if (crlf) text = text.replace(/\n/g, '\r\n');
  if (like === '' || /\n$/.test(like)) text += crlf ? '\r\n' : '\n';
  return text;
}

/** Read and validate settings.json. Returns { exists, text, obj }. Throws InitError when it cannot be used. */
function readSettings(file, rel) {
  if (!fs.existsSync(file)) return { exists: false, text: '', obj: {} };
  const text = fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
  let obj;
  try {
    obj = JSON.parse(text);
  } catch (e) {
    throw new InitError(`${rel} is not valid JSON (${e.message}). Nothing was changed. Fix or remove the file and run the installer again.`);
  }
  if (!isObject(obj)) throw new InitError(`${rel} does not hold a JSON object. Nothing was changed.`);
  if ('hooks' in obj && !isObject(obj.hooks)) throw new InitError(`"hooks" in ${rel} is not an object. Nothing was changed.`);
  for (const [ev, groups] of Object.entries(obj.hooks ?? {})) {
    if (!Array.isArray(groups)) throw new InitError(`hooks.${ev} in ${rel} is not an array. Nothing was changed.`);
  }
  return { exists: true, text, obj };
}

/** Add our hooks. Returns the entries added and whether the `hooks` key was created. */
function mergeHooks(obj) {
  const added = [];
  const hooksKeyCreated = !('hooks' in obj);
  if (hooksKeyCreated) obj.hooks = {};
  for (const [event, timeout] of HOOK_EVENTS) {
    const groups = (obj.hooks[event] ??= []);
    const present = groups.some((g) => isObject(g) && Array.isArray(g.hooks) && g.hooks.some((h) => isOurHandler(h, event)));
    if (present) continue;
    const handler = hookHandler(event, timeout);
    groups.push({ hooks: [handler] });
    added.push({ event, handler });
  }
  for (const [event] of HOOK_EVENTS) if (Array.isArray(obj.hooks[event]) && obj.hooks[event].length === 0) delete obj.hooks[event];
  if (hooksKeyCreated && Object.keys(obj.hooks).length === 0) delete obj.hooks;
  return { added, hooksKeyCreated };
}

/** Remove the hook entries listed in the manifest. */
function removeHooks(obj, entries, hooksKeyCreated) {
  if (!isObject(obj.hooks)) return 0;
  let removed = 0;
  for (const { event, handler } of entries) {
    const groups = obj.hooks[event];
    if (!Array.isArray(groups)) continue;
    for (const g of groups) {
      if (!isObject(g) || !Array.isArray(g.hooks)) continue;
      const i = g.hooks.findIndex((h) => deepEqual(h, handler));
      if (i >= 0) {
        g.hooks.splice(i, 1);
        removed++;
        break;
      }
    }
    obj.hooks[event] = groups.filter((g) => !(isObject(g) && Array.isArray(g.hooks) && g.hooks.length === 0 && Object.keys(g).every((k) => k === 'hooks' || k === 'matcher')));
    if (obj.hooks[event].length === 0) delete obj.hooks[event];
  }
  if (hooksKeyCreated && Object.keys(obj.hooks).length === 0) delete obj.hooks;
  return removed;
}

// ---------------------------------------------------------------------------------------------------------------
// Filesystem helper that records what it does and honours --dry-run

class Workspace {
  constructor(root, dryRun) {
    this.root = root;
    this.dryRun = dryRun;
    this.changes = [];
    this.dirsCreated = [];
    this.planned = new Set();
  }

  abs(rel) {
    return path.join(this.root, ...rel.split('/'));
  }

  exists(rel) {
    return fs.existsSync(this.abs(rel));
  }

  read(rel) {
    try {
      return fs.readFileSync(this.abs(rel));
    } catch {
      return null;
    }
  }

  note(action, rel, extra = '') {
    this.changes.push({ action, path: rel, note: extra });
  }

  ensureDir(relDir) {
    const missing = [];
    let cur = relDir;
    while (cur && cur !== '.' && !this.planned.has(cur) && !this.exists(cur)) {
      missing.unshift(cur);
      cur = path.posix.dirname(cur);
    }
    for (const d of missing) {
      this.planned.add(d);
      this.dirsCreated.push(d);
      if (!this.dryRun) fs.mkdirSync(this.abs(d));
    }
  }

  write(rel, content) {
    this.ensureDir(path.posix.dirname(rel));
    if (!this.dryRun) fs.writeFileSync(this.abs(rel), content);
  }

  remove(rel) {
    if (!this.dryRun) fs.rmSync(this.abs(rel), { force: true });
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Manifest

function readManifest(ws) {
  const buf = ws.read(`.claude/${NAME}/${MANIFEST_NAME}`);
  if (!buf) return null;
  try {
    const m = JSON.parse(buf.toString('utf8'));
    if (!isObject(m) || !Array.isArray(m.files)) throw new Error('unexpected shape');
    return m;
  } catch (e) {
    throw new InitError(`.claude/${NAME}/${MANIFEST_NAME} cannot be read (${e.message}). Fix or remove it and run the installer again.`);
  }
}

function checkNode(opts) {
  const v = opts.nodeVersion ?? process.versions.node;
  if (Number(String(v).split('.')[0]) < MIN_NODE_MAJOR) throw new InitError(`${DISPLAY_NAME} needs Node.js ${MIN_NODE_MAJOR} or newer; this is Node.js ${v}.`);
}

function resolveOpts(opts) {
  const env = opts.env ?? process.env;
  const projectDir = path.resolve(opts.projectDir ?? env.CLAUDE_PROJECT_DIR ?? process.cwd());
  const sourceDir = path.resolve(opts.sourceDir ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
  const log = opts.log ?? ((s) => process.stdout.write(`${s}\n`));
  return { env, projectDir, sourceDir, log, dryRun: Boolean(opts.dryRun) };
}

function report(ws, log, dryRun) {
  const pre = dryRun ? 'would ' : '';
  const verbs = { create: 'create', update: 'update', remove: 'remove' };
  const counts = {};
  for (const c of ws.changes) {
    if (verbs[c.action]) counts[c.action] = (counts[c.action] ?? 0) + 1;
    if (dryRun || !verbs[c.action]) log(`${dryRun && verbs[c.action] ? 'would ' : ''}${c.action.padEnd(6)} ${c.path}${c.note ? `  (${c.note})` : ''}`);
  }
  const summary = Object.entries(counts).map(([k, n]) => `${pre}${verbs[k]} ${n}`).join(', ');
  log(summary ? `${dryRun ? '[dry run, nothing written] ' : ''}${summary}` : `${dryRun ? '[dry run] ' : ''}nothing to change`);
}

// ---------------------------------------------------------------------------------------------------------------
// install / upgrade

async function apply(mode, opts) {
  checkNode(opts);
  const { env, projectDir, sourceDir, log, dryRun } = resolveOpts(opts);
  if (!fs.existsSync(projectDir) || !fs.statSync(projectDir).isDirectory()) throw new InitError(`project directory not found: ${projectDir}`);
  const upgrading = mode === 'upgrade';
  const ws = new Workspace(projectDir, dryRun);
  const src = readSource(sourceDir);
  const prev = readManifest(ws);
  if (upgrading && !prev) throw new InitError(`${DISPLAY_NAME} is not installed here (no .claude/${NAME}/${MANIFEST_NAME}). Run without --upgrade first.`);
  const prevFiles = new Map((prev?.files ?? []).map((f) => [f.path, f]));

  // Everything that can fail is read before the first write.
  const settingsRel = '.claude/settings.json';
  const settings = readSettings(ws.abs(settingsRel), settingsRel);
  const gitignoreBuf = ws.read('.gitignore');
  const agentsDirExisted = ws.exists('.claude/agents');

  /** @type {Map<string, {path:string, sha256:string, kind:string}>} */
  const files = new Map();
  const keep = (rel, kind, hash) => files.set(rel, { path: rel, sha256: hash, kind });
  const notes = [];

  // Agents: the panel and the human edit them, so an edited file is never overwritten.
  for (const item of src.agents) {
    const want = sha256(item.content);
    const old = prevFiles.get(item.path);
    const cur = ws.read(item.path);
    if (old) {
      if (!cur) {
        notes.push(`${item.path} was deleted by hand; not restored`);
        ws.note('keep', item.path, 'deleted by hand, not restored');
      } else if (sha256(cur) !== old.sha256) {
        keep(item.path, 'agent', old.sha256);
        ws.note('keep', item.path, 'edited, kept');
      } else if (upgrading && want !== old.sha256) {
        ws.write(item.path, item.content);
        ws.note('update', item.path);
        keep(item.path, 'agent', want);
      } else {
        keep(item.path, 'agent', old.sha256);
      }
    } else if (!cur) {
      ws.write(item.path, item.content);
      ws.note('create', item.path);
      keep(item.path, 'agent', want);
    } else if (sha256(cur) === want) {
      keep(item.path, 'agent', want);
    } else {
      ws.note('keep', item.path, 'already exists, not touched');
    }
  }

  // Skill: refreshed on every run. A same-named skill the human wrote before init ran is not ours to replace.
  for (const item of src.skills) {
    const want = sha256(item.content);
    const old = prevFiles.get(item.path);
    const cur = ws.read(item.path);
    if (cur && !old && sha256(cur) !== want) {
      ws.note('keep', item.path, 'already exists, not touched');
      continue;
    }
    if (!cur || sha256(cur) !== want) {
      ws.write(item.path, item.content);
      ws.note(cur ? 'update' : 'create', item.path);
    }
    keep(item.path, 'skill', want);
  }

  // Runtime: ours entirely, refreshed on every run.
  for (const item of src.runtime) {
    const want = sha256(item.content);
    const cur = ws.read(item.path);
    if (!cur || sha256(cur) !== want) {
      ws.write(item.path, item.content);
      ws.note(cur ? 'update' : 'create', item.path);
    }
    keep(item.path, 'runtime', want);
  }
  if (upgrading) {
    for (const old of prev.files) {
      if (old.kind !== 'runtime' || files.has(old.path)) continue;
      const cur = ws.read(old.path);
      if (cur && sha256(cur) === old.sha256) {
        ws.remove(old.path);
        ws.note('remove', old.path, 'no longer part of the runtime');
      }
    }
  }

  // Human-owned state: only ever created.
  const stateFiles = new Set(prev?.stateFiles ?? []);
  for (const item of src.state) {
    if (ws.exists(item.path)) continue;
    ws.write(item.path, item.content);
    ws.note('create', item.path, 'yours to edit; never overwritten');
    stateFiles.add(item.path);
  }

  // settings.json: hooks and statusline.
  const hooks = mergeHooks(settings.obj);
  let statusLine = prev?.statusLine ?? { added: false };
  let statusLineSnippetNeeded = false;
  if (!('statusLine' in settings.obj)) {
    settings.obj.statusLine = statusLineValue();
    statusLine = { added: true, value: settings.obj.statusLine };
  } else if (!(statusLine.added && deepEqual(settings.obj.statusLine, statusLine.value))) {
    statusLineSnippetNeeded = true;
  }
  const settingsLike = settings.exists ? settings.text : '';
  const settingsText = serializeSettings(settings.obj, settingsLike);
  const changedSettings = !settings.exists || JSON.stringify(JSON.parse(settings.text)) !== JSON.stringify(settings.obj);
  let settingsInfo = prev?.settings ?? {
    existed: settings.exists,
    original: settings.exists && serializeSettings(JSON.parse(settings.text), settings.text) !== settings.text ? settings.text : null,
  };
  if (changedSettings) {
    ws.write(settingsRel, settingsText);
    ws.note(settings.exists ? 'update' : 'create', settingsRel, `${hooks.added.length} hook entries${statusLine.added && !prev?.statusLine?.added ? ', statusLine' : ''}`);
  }
  settingsInfo = { ...settingsInfo, writtenSha: sha256(changedSettings ? settingsText : settings.text) };
  const hookEntries = [...(prev?.hooks ?? []), ...hooks.added].filter((e, i, a) => a.findIndex((x) => x.event === e.event && deepEqual(x.handler, e.handler)) === i);

  // .gitignore
  const gi = gitignoreBuf ? gitignoreBuf.toString('utf8') : '';
  const present = new Set(gi.split(/\r?\n/).map((l) => l.trim()));
  const missing = GITIGNORE_LINES.filter((l) => !present.has(l));
  const rules = missing.filter((l) => !l.startsWith('#'));
  const gitignore = { created: prev?.gitignore?.created ?? !gitignoreBuf, lines: [...(prev?.gitignore?.lines ?? [])] };
  if (rules.length > 0) {
    const nl = /\r\n/.test(gi) ? '\r\n' : '\n';
    const block = (gi && !/\n$/.test(gi) ? nl : '') + (gi ? nl : '') + missing.join(nl) + nl;
    ws.write('.gitignore', gi + block);
    ws.note(gitignoreBuf ? 'update' : 'create', '.gitignore', `${rules.length} lines`);
    gitignore.lines.push(...missing);
  }

  // Manifest
  const manifest = {
    name: NAME,
    version: src.version,
    files: [...files.values()].sort((a, b) => (a.path < b.path ? -1 : 1)),
    dirsCreated: [...new Set([...(prev?.dirsCreated ?? []), ...ws.dirsCreated])],
    stateFiles: [...stateFiles].sort(),
    hooks: hookEntries,
    hooksKeyCreated: prev?.hooksKeyCreated ?? hooks.hooksKeyCreated,
    statusLine,
    gitignore,
    settings: settingsInfo,
  };
  const manifestRel = `.claude/${NAME}/${MANIFEST_NAME}`;
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  if (ws.read(manifestRel)?.toString('utf8') !== manifestText) {
    // dirsCreated must include the folders created for the manifest itself, so write it after planning them.
    ws.ensureDir(path.posix.dirname(manifestRel));
    manifest.dirsCreated = [...new Set([...manifest.dirsCreated, ...ws.dirsCreated])];
    const text = `${JSON.stringify(manifest, null, 2)}\n`;
    ws.write(manifestRel, text);
    ws.note(prev ? 'update' : 'create', manifestRel);
  }

  report(ws, log, dryRun);
  for (const n of notes) log(`note: ${n}`);

  // Messages
  if (env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS === '1') {
    log(`warning: CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1 is set. ${DISPLAY_NAME} uses subagents and hooks, not Agent Teams (ADR 1); unset it.`);
  }
  if (statusLineSnippetNeeded) log(statusLineSnippet());
  if (!agentsDirExisted) log('Claude Code must be restarted (quit it and open it again in this project) for the new agents to be seen.');
  log('Project hooks only run once Claude Code trusts this folder: accept the trust prompt when it opens the project.');

  // Third-party skills
  const skillsMode = opts.skills ?? 'skip';
  await thirdPartySkills({ mode: dryRun ? (skillsMode === 'skip' ? 'skip' : 'list') : skillsMode, projectDir, ask: opts.ask, run: opts.run, log });

  const cli = `node .claude/${NAME}/cli.mjs`;
  log('');
  log('Next:');
  log(`  1. Start the panel:      ${cli} start`);
  log(`  2. Think a task through: /${NAME} ideate <task>`);
  log(`  3. Build it:             /${NAME} build <task>`);
  return { changes: ws.changes, manifest, notes };
}

export function install(opts = {}) {
  return apply('install', opts);
}

export function upgrade(opts = {}) {
  return apply('upgrade', opts);
}

// ---------------------------------------------------------------------------------------------------------------
// uninstall

export async function uninstall(opts = {}) {
  checkNode(opts);
  const { projectDir, log, dryRun } = resolveOpts(opts);
  const ws = new Workspace(projectDir, dryRun);
  const m = readManifest(ws);
  if (!m) throw new InitError(`${DISPLAY_NAME} is not installed here (no .claude/${NAME}/${MANIFEST_NAME}).`);

  // Files whose content still matches.
  for (const f of m.files) {
    const cur = ws.read(f.path);
    if (!cur) continue;
    if (sha256(cur) !== f.sha256) {
      ws.note('keep', f.path, 'changed since install, left in place');
      continue;
    }
    ws.remove(f.path);
    ws.note('remove', f.path);
  }

  // settings.json: only what init added.
  const settingsRel = '.claude/settings.json';
  try {
    const s = readSettings(ws.abs(settingsRel), settingsRel);
    if (s.exists) {
      const untouchedSinceInit = m.settings?.writtenSha && sha256(s.text) === m.settings.writtenSha;
      const removedHooks = removeHooks(s.obj, m.hooks ?? [], m.hooksKeyCreated);
      let removedStatus = false;
      if (m.statusLine?.added && deepEqual(s.obj.statusLine, m.statusLine.value)) {
        delete s.obj.statusLine;
        removedStatus = true;
      }
      if (removedHooks > 0 || removedStatus) {
        if (m.settings && m.settings.existed === false && Object.keys(s.obj).length === 0) {
          ws.remove(settingsRel);
          ws.note('remove', settingsRel, 'created by init');
        } else {
          const text = untouchedSinceInit && typeof m.settings?.original === 'string' ? m.settings.original : serializeSettings(s.obj, s.text);
          ws.write(settingsRel, text);
          ws.note('update', settingsRel, `${removedHooks} hook entries${removedStatus ? ', statusLine' : ''} removed`);
        }
      }
    }
  } catch (e) {
    if (!(e instanceof InitError)) throw e;
    ws.note('keep', settingsRel, `${e.message.split('. ')[0]}; hook entries not removed`);
  }

  // The manifest goes last among the files, then the empty folders init created (deepest first).
  const manifestRel = `.claude/${NAME}/${MANIFEST_NAME}`;
  ws.remove(manifestRel);
  ws.note('remove', manifestRel);
  if (!dryRun) {
    for (const d of [...(m.dirsCreated ?? [])].filter((x) => x !== STATE_DIR && !x.startsWith(`${STATE_DIR}/`)).sort((a, b) => b.split('/').length - a.split('/').length)) {
      try {
        fs.rmdirSync(ws.abs(d));
      } catch {
        // not empty or already gone
      }
    }
  }

  report(ws, log, dryRun);
  log(`The runtime-state folder ${STATE_DIR}/ was not deleted: it holds your flow and mode prompts.`);
  log(`The ${STATE_DIR}/ lines in .gitignore were kept for the same reason (the folder also holds a secret).`);
  return { changes: ws.changes };
}

// ---------------------------------------------------------------------------------------------------------------
// Third-party skills

export function skillTable() {
  const lines = ['Third-party skills the team can use (never copied by init; each has its own installer):', ''];
  for (const s of THIRD_PARTY_SKILLS) lines.push(...skillBlock(s), '');
  return lines.join('\n').trimEnd();
}

function skillBlock(s) {
  return [`- ${s.id}  (${s.licence})`, `    source:  ${s.source}`, `    used by: ${s.usedBy.join(', ')}`, `    command: ${s.command}`, `    runs:    ${s.runs}`];
}

export function defaultAsk() {
  return (question) =>
    new Promise((resolve) => {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      let answered = false;
      rl.question(question, (a) => {
        answered = true;
        rl.close();
        resolve(a);
      });
      rl.on('close', () => {
        if (!answered) resolve('');
      });
    });
}

export function defaultRun() {
  // The command strings come from THIRD_PARTY_SKILLS, never from input; a shell is needed to find npx on Windows.
  return (command, { cwd }) =>
    new Promise((resolve) => {
      const child = spawn(command, { cwd, shell: true, stdio: 'inherit' });
      child.on('error', () => resolve(1));
      child.on('close', (code) => resolve(code ?? 1));
    });
}

export async function thirdPartySkills({ mode, projectDir, ask, run, log }) {
  const results = [];
  if (mode === 'skip') return results;
  if (mode === 'list') {
    log('');
    log(skillTable());
    return results;
  }
  const askFn = ask ?? defaultAsk();
  const runFn = run ?? defaultRun();
  log('');
  log('Third-party skills. Nothing is installed unless you answer y.');
  for (const s of THIRD_PARTY_SKILLS) {
    log('');
    for (const l of skillBlock(s)) log(l);
    const answer = await askFn(`Install ${s.id}? [y/N] `);
    if (!/^\s*y(es)?\s*$/i.test(String(answer ?? ''))) {
      results.push({ id: s.id, ran: false });
      log(`skipped ${s.id}`);
      continue;
    }
    let code;
    try {
      code = await runFn(s.command, { cwd: projectDir });
    } catch {
      code = 1;
    }
    results.push({ id: s.id, ran: true, code });
    log(`${s.command} exited with code ${code}${code === 0 ? '' : '; init carries on, the agents use their fallback'}`);
  }
  return results;
}

// ---------------------------------------------------------------------------------------------------------------
// Command line

const USAGE = `usage: node init.mjs [--project <dir>] [--upgrade] [--uninstall] [--skills ask|list|skip] [--dry-run] [--source <dir>]`;

export function parseCli(argv) {
  const o = { upgrade: false, uninstall: false, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new InitError(`${a} needs a value\n${USAGE}`);
      return v;
    };
    if (a === '--project') o.projectDir = value();
    else if (a === '--source') o.sourceDir = value();
    else if (a === '--skills') o.skills = value();
    else if (a === '--upgrade') o.upgrade = true;
    else if (a === '--uninstall') o.uninstall = true;
    else if (a === '--dry-run') o.dryRun = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else throw new InitError(`unknown argument ${a}\n${USAGE}`);
  }
  if (o.skills !== undefined && !['ask', 'list', 'skip'].includes(o.skills)) throw new InitError(`--skills takes ask, list or skip\n${USAGE}`);
  if (o.upgrade && o.uninstall) throw new InitError(`--upgrade and --uninstall cannot be combined\n${USAGE}`);
  return o;
}

export async function main(argv = process.argv.slice(2)) {
  try {
    const o = parseCli(argv);
    if (o.help) {
      process.stdout.write(`${USAGE}\n`);
      return 0;
    }
    if (o.uninstall) await uninstall(o);
    else if (o.upgrade) await upgrade({ ...o, skills: o.skills ?? 'skip' });
    else await install({ ...o, skills: o.skills ?? (process.stdin.isTTY ? 'ask' : 'list') });
    return 0;
  } catch (e) {
    process.stderr.write(`${e instanceof InitError ? '' : 'unexpected error: '}${e.message}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = await main();
}
