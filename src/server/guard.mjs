// Protected-file rules for Edit, Write, NotebookEdit and, best effort, Bash.
// A guard-rail, not a security boundary: it only looks at obvious writes.

import { NAME, STATE_DIR } from '../name.mjs';

/** Runtime-state directory name, lower-case and regex-escaped (for example "\.antfarm"). */
const esc = (s) => s.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const STATE = esc(STATE_DIR);

export const PROTECTED_REASON = `Only the human changes the team, the skills and the flow. Propose it with \`${NAME} suggest-agent\` or \`${NAME} suggest-skill\`.`;
export const KEEPER_REASON =
  'Only the keeper edits project memory (GLOSSARY.md, PRODUCT.md, docs/adr and the approved spec). Hand the change to the keeper through whoever delegated to you.';

export const FILE_TOOLS = ['Edit', 'Write', 'NotebookEdit'];

/** Protected for everyone (lower-case, project-relative, forward slashes). */
const PROTECTED = [
  /^\.claude\/agents(\/|$)/,
  /^\.claude\/skills(\/|$)/,
  /^\.claude\/settings[^/]*\.json$/,
  new RegExp(`^${STATE}/flow\\.json$`),
  new RegExp(`^${STATE}/secret$`),
  new RegExp(`^${STATE}/modes(/|$)`), // the mode prompts belong to the human
  new RegExp(`^\\.claude/${esc(NAME)}(/|$)`), // the installed runtime
];
/** Editable only by the keeper. */
const KEEPER_ONLY = [/^glossary\.md$/, /^product\.md$/, /^docs\/adr(\/|$)/, /^docs\/spec(-[^/]*)?\.md$/];

/**
 * Normalise a path to a project-relative, lower-case, forward-slash form.
 * Returns null when the path is outside the project. Handles Windows backslashes, drive letters,
 * Git-Bash style /c/... paths, and "." / ".." segments.
 * @param {string} p
 * @param {string} [cwd]
 * @returns {string | null}
 */
export function normalizeProjectPath(p, cwd) {
  if (typeof p !== 'string' || p === '') return null;
  const drive = /^[a-zA-Z]:/;
  const fix = (s, lenient) => {
    let x = s.replace(/\\/g, '/');
    if (lenient && /^\/[a-zA-Z](\/|$)/.test(x)) x = `${x[1]}:${x.slice(2)}`; // /c/Users -> c:/Users
    return x;
  };
  const cwdDrive = typeof cwd === 'string' && drive.test(cwd.trim());
  const path = fix(p.trim(), cwdDrive);
  const root = typeof cwd === 'string' && cwd.trim() ? fix(cwd.trim(), cwdDrive).replace(/\/+$/, '') : '';
  const absolute = path.startsWith('/') || drive.test(path);

  /** @type {string} */
  let rel;
  if (absolute) {
    if (!root) return null;
    const a = path.toLowerCase();
    const r = root.toLowerCase();
    if (a !== r && !a.startsWith(`${r}/`)) return null;
    rel = path.slice(root.length);
  } else rel = path;

  const out = [];
  for (const seg of rel.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (out.length === 0) return null;
      out.pop();
    } else out.push(seg);
  }
  return out.join('/').toLowerCase();
}

/**
 * Classify a project-relative (normalised) path.
 * @param {string} rel
 * @returns {'protected' | 'keeper' | null}
 */
export function classifyPath(rel) {
  if (PROTECTED.some((re) => re.test(rel))) return 'protected';
  if (KEEPER_ONLY.some((re) => re.test(rel))) return 'keeper';
  return null;
}

/**
 * May this actor write to this path? Returns a deny reason or null.
 * @param {string} p raw path from the tool input
 * @param {{ cwd?: string, agent_type?: string }} actor
 * @returns {string | null}
 */
export function checkPath(p, actor) {
  let rel = normalizeProjectPath(p, actor.cwd);
  if (rel === null) {
    // Absolute path and no usable cwd: fall back to looking for the protected markers anywhere.
    const hasCwd = typeof actor.cwd === 'string' && actor.cwd.trim() !== '';
    if (hasCwd || typeof p !== 'string') return null;
    const segs = p.replace(/\\/g, '/').toLowerCase().split('/').filter(Boolean);
    for (let i = 0; i < segs.length; i++) {
      if (classifyPath(segs.slice(i).join('/')) === 'protected') return PROTECTED_REASON;
    }
    return null;
  }
  const kind = classifyPath(rel);
  if (kind === 'protected') return PROTECTED_REASON;
  if (kind === 'keeper' && actor.agent_type !== 'keeper') return KEEPER_REASON;
  return null;
}

/**
 * Shell-ish tokenizer: splits on whitespace, honours quotes, and returns command segments split on
 * ; && || | and newlines. Redirections stay as tokens (">", ">>", ">file", "2>file").
 * @param {string} command
 * @returns {string[][]}
 */
export function tokenizeCommand(command) {
  const segments = [];
  let tokens = [];
  let cur = '';
  let quote = '';
  let has = false;
  const endToken = () => {
    if (has) tokens.push(cur);
    cur = '';
    has = false;
  };
  const endSegment = () => {
    endToken();
    if (tokens.length) segments.push(tokens);
    tokens = [];
  };
  const s = String(command ?? '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === quote) quote = '';
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
    } else if (/\s/.test(ch)) {
      if (ch === '\n') endSegment();
      else endToken();
    } else if (ch === '>') {
      // A redirection operator is its own token, keeping an fd prefix such as the 2 in 2>.
      if (!/^\d*$/.test(cur)) endToken();
      cur += ch;
      has = true;
      if (s[i + 1] === '>') {
        cur += '>';
        i += 1;
      }
      if (s[i + 1] !== '&') endToken();
    } else if (ch === ';' || ch === '|' || (ch === '&' && s[i + 1] === '&')) {
      if (ch === '&' || (ch === '|' && s[i + 1] === '|')) i += 1;
      endSegment();
    } else {
      cur += ch;
      has = true;
    }
  }
  endSegment();
  return segments;
}

/** Write targets of one tokenized segment. @param {string[]} toks @returns {string[]} */
function segmentTargets(toks) {
  const targets = [];
  const rest = [];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    const m = /^(?:\d*|&)>>?\|?(.*)$/.exec(t);
    if (m && !t.startsWith('>&') && !/^\d*>&/.test(t)) {
      const target = m[1] || toks[++i];
      if (target && !target.startsWith('&') && target !== '/dev/null') targets.push(target);
    } else rest.push(t);
  }
  let k = 0;
  while (k < rest.length && (/^[A-Za-z_]\w*=/.test(rest[k]) || rest[k] === 'sudo' || rest[k] === 'command')) k++;
  const cmd = (rest[k] ?? '').replace(/^.*[\\/]/, '').replace(/\.exe$/i, '');
  const args = rest.slice(k + 1);
  const operands = args.filter((a) => !a.startsWith('-'));
  switch (cmd) {
    case 'tee':
    case 'rm':
    case 'mv':
      targets.push(...operands);
      break;
    case 'cp':
      if (operands.length) targets.push(operands.at(-1));
      break;
    case 'sed': {
      const inPlace = args.some((a) => /^-[a-zA-Z]*i/.test(a) || a === '--in-place' || a.startsWith('--in-place='));
      if (inPlace) targets.push(...(args.some((a) => a === '-e' || a === '-f') ? operands : operands.slice(1)));
      break;
    }
    default:
  }
  return targets;
}

/**
 * Best-effort check of a Bash command for obvious writes to protected paths.
 * @param {string} command
 * @param {{ cwd?: string, agent_type?: string }} actor
 * @returns {string | null} deny reason or null
 */
export function checkBash(command, actor) {
  for (const seg of tokenizeCommand(command)) {
    for (const target of segmentTargets(seg)) {
      const reason = checkPath(target, actor);
      if (reason) return reason;
    }
  }
  return null;
}

/**
 * Entry point for the router.
 * @param {string} toolName
 * @param {Record<string, any> | undefined} toolInput
 * @param {{ cwd?: string, agent_type?: string }} actor
 * @returns {string | null} deny reason or null
 */
export function checkTool(toolName, toolInput, actor) {
  const input = toolInput && typeof toolInput === 'object' ? toolInput : {};
  if (FILE_TOOLS.includes(toolName)) {
    const p = input.file_path ?? input.notebook_path ?? input.path;
    return typeof p === 'string' ? checkPath(p, actor) : null;
  }
  if (toolName === 'Bash') return typeof input.command === 'string' ? checkBash(input.command, actor) : null;
  return null;
}
