// Front matter of agent files: a deliberately small, lossless subset of YAML.
//
// Supported value forms (top-level keys only):
//   key: value              flat scalar (optionally quoted)
//   key: [a, b]             inline list
//   key: a, b               comma-separated string (use asList() to split it)
//   key:                    block list, followed by lines "  - item"
//   key: |  /  key: >       multi-line scalar (continuation lines are indented)
//
// The document keeps the raw text of every line, so serialising an unmodified document returns the
// exact input (including CRLF) and editing one key never touches the text of the others.

/**
 * @typedef {string | string[]} FieldValue
 *
 * @typedef {object} Entry
 * @property {string | null} key  Null for comments, blank lines and anything not parsed as a key.
 * @property {string[]} lines     Raw lines, each with its own line terminator.
 *
 * @typedef {object} FrontmatterDoc
 * @property {boolean} hasFrontmatter
 * @property {string} open        Raw opening fence line ('' when there is no front matter).
 * @property {Entry[]} entries
 * @property {string} close       Raw closing fence line.
 * @property {string} body        Everything after the closing fence, untouched.
 * @property {Record<string, FieldValue>} data  Parsed values, derived from the entries.
 */

const KEY_RE = /^([A-Za-z_][\w-]*)[ \t]*:(.*)$/;

/** @param {string} line */
function stripEol(line) {
  return line.replace(/\r?\n$/, '');
}

/** @param {string} s */
function unquote(s) {
  const t = s.trim();
  if (t.length >= 2 && ((t[0] === '"' && t.at(-1) === '"') || (t[0] === "'" && t.at(-1) === "'"))) {
    return t.slice(1, -1);
  }
  return t;
}

/** Split on commas that are outside quotes. @param {string} s @returns {string[]} */
function splitCommas(s) {
  const out = [];
  let cur = '';
  let quote = '';
  for (const ch of s) {
    if (quote) {
      if (ch === quote) quote = '';
      cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === ',') {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out.map(unquote).filter((x) => x !== '');
}

/** @param {Entry} entry @returns {FieldValue} */
function parseEntryValue(entry) {
  const m = KEY_RE.exec(stripEol(entry.lines[0]));
  const rest = (m ? m[2] : '').trim();
  const cont = entry.lines.slice(1).map(stripEol);
  if (rest === '') {
    const items = cont.map((l) => /^\s*-\s*(.*)$/.exec(l)).filter(Boolean).map((x) => unquote(x[1]));
    if (items.length > 0) return items;
    return cont.map((l) => l.trim()).filter(Boolean).join(' ');
  }
  if (/^[|>][+-]?$/.test(rest)) {
    const sep = rest[0] === '|' ? '\n' : ' ';
    return cont.map((l) => l.trim()).filter(Boolean).join(sep);
  }
  if (rest.startsWith('[') && rest.endsWith(']')) return splitCommas(rest.slice(1, -1));
  const extra = cont.map((l) => l.trim()).filter(Boolean);
  return [unquote(rest), ...extra].join(' ');
}

/**
 * Parse a markdown file with optional front matter.
 * @param {string} text
 * @returns {FrontmatterDoc}
 */
export function parseFrontmatter(text) {
  const src = typeof text === 'string' ? text : '';
  const lines = src.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const none = { hasFrontmatter: false, open: '', entries: [], close: '', body: src, data: {} };
  if (lines.length === 0 || stripEol(lines[0]).trimEnd() !== '---') return none;
  let closeAt = -1;
  for (let i = 1; i < lines.length; i++) {
    if (stripEol(lines[i]).trimEnd() === '---') {
      closeAt = i;
      break;
    }
  }
  if (closeAt === -1) return none;

  /** @type {Entry[]} */
  const entries = [];
  for (const line of lines.slice(1, closeAt)) {
    const bare = stripEol(line);
    const isKey = !/^\s/.test(bare) && KEY_RE.test(bare);
    if (isKey) entries.push({ key: KEY_RE.exec(bare)[1], lines: [line] });
    else if (entries.length > 0 && entries.at(-1).key !== null && /^\s/.test(bare)) entries.at(-1).lines.push(line);
    else entries.push({ key: null, lines: [line] });
  }
  /** @type {Record<string, FieldValue>} */
  const data = {};
  for (const e of entries) if (e.key !== null) data[e.key] = parseEntryValue(e);
  return {
    hasFrontmatter: true,
    open: lines[0],
    entries,
    close: lines[closeAt],
    body: lines.slice(closeAt + 1).join(''),
    data,
  };
}

/**
 * Serialise a document. An unmodified parse result serialises to the exact original text.
 * @param {FrontmatterDoc} doc
 * @returns {string}
 */
export function serialiseFrontmatter(doc) {
  if (!doc.hasFrontmatter) return doc.body;
  return doc.open + doc.entries.map((e) => e.lines.join('')).join('') + doc.close + doc.body;
}

/**
 * Split a field into a list: accepts arrays, inline lists and comma-separated strings.
 * @param {FieldValue | undefined | null} value
 * @returns {string[]}
 */
export function asList(value) {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean);
  return splitCommas(String(value));
}

/** @param {string} v */
function formatScalar(v) {
  const s = String(v);
  const needsQuotes = s === '' || /^\s|\s$/.test(s) || /^[[\]{}&*!|>'"%@`#-]/.test(s) || /: |\s#/.test(s) || s.includes('\n');
  return needsQuotes ? JSON.stringify(s) : s;
}

/**
 * Return a copy of the document with one key set. Replaces the key's lines in place (keeping its
 * position and, for lists, its current style); appends a new key at the end of the header.
 * @param {FrontmatterDoc} doc
 * @param {string} key
 * @param {FieldValue} value
 * @returns {FrontmatterDoc}
 */
export function setField(doc, key, value) {
  if (!doc.hasFrontmatter) throw new Error('document has no front matter');
  if (!/^[A-Za-z_][\w-]*$/.test(key)) throw new Error(`invalid key: ${key}`);
  const eol = /\r\n$/.test(doc.open) ? '\r\n' : '\n';
  const idx = doc.entries.findIndex((e) => e.key === key);
  const old = idx >= 0 ? doc.entries[idx] : null;
  let style = 'inline';
  if (old) {
    const first = stripEol(old.lines[0]);
    const rest = (KEY_RE.exec(first)?.[2] ?? '').trim();
    if (rest === '' && old.lines.length > 1) style = 'block';
    else if (rest.startsWith('[')) style = 'inline';
    else if (Array.isArray(value) && rest !== '') style = 'comma';
  }
  /** @type {string[]} */
  let lines;
  if (Array.isArray(value)) {
    if (style === 'block') lines = [`${key}:${eol}`, ...value.map((v) => `  - ${formatScalar(v)}${eol}`)];
    else if (style === 'comma') lines = [`${key}: ${value.map(String).join(', ')}${eol}`];
    else lines = [`${key}: [${value.map(formatScalar).join(', ')}]${eol}`];
  } else {
    lines = [`${key}: ${formatScalar(value)}${eol}`];
  }
  const entry = { key, lines };
  const entries = doc.entries.slice();
  if (idx >= 0) entries[idx] = entry;
  else {
    // The previous last line may lack a terminator only if the file ended there; the fence follows, so it has one.
    entries.push(entry);
  }
  const data = { ...doc.data, [key]: Array.isArray(value) ? value.map(String) : String(value) };
  return { ...doc, entries, data };
}

/**
 * Return a copy of the document without a key.
 * @param {FrontmatterDoc} doc
 * @param {string} key
 * @returns {FrontmatterDoc}
 */
export function removeField(doc, key) {
  const entries = doc.entries.filter((e) => e.key !== key);
  const data = { ...doc.data };
  delete data[key];
  return { ...doc, entries, data };
}
