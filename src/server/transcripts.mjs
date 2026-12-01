// Helpers for Claude Code transcripts: where a subagent's transcript lives, and how its hand-back is framed.
//
// Path: <dir>/<session_id>.jsonl is the session, <dir>/<session_id>/subagents/agent-<agent_id>.jsonl
// Pure string work with either separator: the path comes from a hook payload, possibly written on Windows.

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * @param {unknown} sessionTranscript  the `transcript_path` of any hook payload
 * @param {unknown} agentId
 * @returns {string | null} null when either input is missing or odd
 */
export function subagentTranscriptPath(sessionTranscript, agentId) {
  if (typeof sessionTranscript !== 'string' || typeof agentId !== 'string' || !SAFE_ID.test(agentId)) return null;
  if (!/\.jsonl$/i.test(sessionTranscript)) return null;
  const stem = sessionTranscript.slice(0, -'.jsonl'.length);
  const sep = stem.includes('\\') && !stem.includes('/') ? '\\' : '/';
  return `${stem}${sep}subagents${sep}agent-${agentId}.jsonl`;
}

const HANDBACK = '[Subagent hand-back]';

/**
 * A subagent's report reaches its parent wrapped by the harness: a header line starting "[Subagent hand-back]",
 * the report with every line indented two spaces, then trailer lines ("agentId: ...", "<usage>..."). Return the
 * report alone, de-indented. Text without that frame is returned unchanged; a frame this cannot parse too.
 * @param {string} text
 * @returns {string}
 */
export function stripHandback(text) {
  if (typeof text !== 'string' || !text.startsWith(HANDBACK)) return text;
  const lines = text.split('\n');
  const first = lines.findIndex((l, i) => i > 0 && l.startsWith('  '));
  if (first < 0) return text;
  let last = first;
  while (last + 1 < lines.length && (lines[last + 1].startsWith('  ') || lines[last + 1].trim() === '')) last += 1;
  return lines
    .slice(first, last + 1)
    .map((l) => (l.startsWith('  ') ? l.slice(2) : l))
    .join('\n')
    .trim();
}
