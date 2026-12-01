// Status line: reads the JSON Claude Code passes on stdin and the project's state.json. No network.
// Never throws; on any error it prints the model name or nothing.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { STATE_DIR } from './name.mjs';

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/**
 * Build the line. Pure apart from reading state.json.
 * @param {unknown} input parsed stdin
 * @param {string} [fallbackDir]
 * @returns {string}
 */
export function statusLine(input, fallbackDir) {
  const i = input && typeof input === 'object' ? input : {};
  const model = typeof i.model?.display_name === 'string' ? i.model.display_name : '';
  const pct = Number.isFinite(i.context_window?.used_percentage) ? Math.round(i.context_window.used_percentage) : null;
  const ctx = pct === null ? '' : `ctx ${pct}%`;
  const plain = [model, ctx].filter(Boolean).join(' · ');
  try {
    const sid = typeof i.session_id === 'string' ? i.session_id : '';
    const dir = (typeof i.workspace?.project_dir === 'string' && i.workspace.project_dir) || fallbackDir || process.env.CLAUDE_PROJECT_DIR || process.cwd();
    if (!sid) return plain;
    const state = JSON.parse(fs.readFileSync(path.join(dir, STATE_DIR, 'state.json'), 'utf8'));
    const s = state?.sessions?.[sid];
    if (!s || s.attached !== true) return plain;
    const types = [...new Set((Array.isArray(s.active) ? s.active : []).map((a) => a?.agent_type).filter((t) => typeof t === 'string' && t))];
    const n = (v) => (Number.isFinite(v) && v > 0 ? v : 0);
    const parts = [
      typeof s.phase === 'string' && s.phase ? s.phase : '',
      typeof s.step === 'string' && s.step ? s.step : '',
      types.join(', '),
      n(s.pending_gates) ? plural(n(s.pending_gates), 'approval', 'approvals') : '',
      n(s.pending_questions) ? plural(n(s.pending_questions), 'question', 'questions') : '',
      n(s.pending_messages) ? `${plural(n(s.pending_messages), 'message', 'messages')} waiting` : '',
      ctx,
    ].filter(Boolean);
    return parts.length ? parts.join(' · ') : plain;
  } catch {
    return plain;
  }
}

async function main() {
  let text = '';
  try {
    for await (const chunk of process.stdin) text += chunk;
  } catch {
    // Treated as empty input.
  }
  let input = null;
  try {
    input = JSON.parse(text);
  } catch {
    // Garbage in, short line out.
  }
  let line = '';
  try {
    line = statusLine(input);
  } catch {
    line = '';
  }
  process.stdout.write(`${line}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(() => {});
}
