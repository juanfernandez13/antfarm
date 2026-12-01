// Live powers: reads agent files and says whether a tool is allowed right now.
// A file is re-read only when its mtime changes, so the human's edits apply on the next tool call.

import fs from 'node:fs';
import path from 'node:path';
import { asList, parseFrontmatter } from '../frontmatter.mjs';
import { NAME } from '../name.mjs';

/** Tools Antfarm manages. Anything else (and any name not starting with mcp__) is never denied here. */
export const MANAGED_TOOLS = ['Read', 'Grep', 'Glob', 'Edit', 'Write', 'NotebookEdit', 'Bash', 'WebFetch', 'WebSearch', 'Agent', 'Skill'];

export const POWER_DENY_REASON = `This tool was removed by the human on the panel. Ask for it with \`${NAME} request-power\` if you need it.`;

/**
 * @typedef {object} AgentPowers
 * @property {string} id
 * @property {string[] | null} tools      null when the file has no (or an empty) tools field: everything allowed
 * @property {string[]} disallowedTools
 * @property {string} [model]
 * @property {string} [description]
 */

/** Base name of a tool entry: strips a "(...)" suffix, maps the old name Task to Agent. @param {string} name */
export function baseName(name) {
  const base = String(name ?? '').replace(/\(.*$/s, '').trim();
  return base === 'Task' ? 'Agent' : base;
}

/** @param {string} name */
function isManaged(name) {
  return MANAGED_TOOLS.includes(name) || name.startsWith('mcp__');
}

/**
 * An allow/deny entry matches a tool by base name; an MCP server entry (mcp__server) covers its tools.
 * @param {string} entry @param {string} tool
 */
function entryMatches(entry, tool) {
  if (entry === tool) return true;
  return tool.startsWith('mcp__') && entry.startsWith('mcp__') && tool.startsWith(`${entry}__`);
}

/**
 * Pure decision from an agent's powers.
 * @param {AgentPowers | undefined | null} powers
 * @param {string} toolName
 * @returns {{ allowed: boolean, reason?: string }}
 */
export function checkPowers(powers, toolName) {
  const tool = baseName(toolName);
  if (!powers || !tool || !isManaged(tool)) return { allowed: true };
  const denied = powers.disallowedTools.map(baseName).some((e) => entryMatches(e, tool));
  const listed = powers.tools === null || powers.tools.map(baseName).some((e) => entryMatches(e, tool));
  return denied || !listed ? { allowed: false, reason: POWER_DENY_REASON } : { allowed: true };
}

export class PowersCatalog {
  /** @param {string} agentsDir  Directory holding <agent-id>.md files. */
  constructor(agentsDir) {
    this.dir = agentsDir;
    /** @type {Map<string, { mtimeMs: number, powers: AgentPowers }>} */
    this.cache = new Map();
    /** @type {Map<string, string>} */
    this.directives = new Map();
  }

  /**
   * Current powers of an agent, or undefined when the id is invalid or the file is missing.
   * @param {string} agentType
   * @returns {AgentPowers | undefined}
   */
  get(agentType) {
    if (!/^[a-z][a-z0-9-]*$/.test(String(agentType ?? ''))) return undefined; // never build a path from arbitrary input
    const file = path.join(this.dir, `${agentType}.md`);
    let mtimeMs;
    try {
      mtimeMs = fs.statSync(file).mtimeMs;
    } catch {
      this.cache.delete(agentType);
      return undefined;
    }
    const hit = this.cache.get(agentType);
    if (hit && hit.mtimeMs === mtimeMs) return hit.powers;
    let doc;
    try {
      doc = parseFrontmatter(fs.readFileSync(file, 'utf8'));
    } catch {
      return undefined;
    }
    const tools = asList(doc.data.tools);
    /** @type {AgentPowers} */
    const powers = {
      id: agentType,
      tools: tools.length > 0 ? tools : null,
      disallowedTools: asList(doc.data.disallowedTools),
    };
    if (typeof doc.data.model === 'string') powers.model = doc.data.model;
    if (typeof doc.data.description === 'string') powers.description = doc.data.description;
    this.cache.set(agentType, { mtimeMs, powers });
    return powers;
  }

  /**
   * Is the tool allowed for this agent type right now? Unknown agents are allowed.
   * @param {string} agentType
   * @param {string} toolName
   * @returns {{ allowed: boolean, reason?: string }}
   */
  check(agentType, toolName) {
    return checkPowers(this.get(agentType), toolName);
  }

  /** @param {string} agentType @param {string} text  Empty text clears the directive. */
  setDirective(agentType, text) {
    if (text) this.directives.set(agentType, text);
    else this.directives.delete(agentType);
  }

  /** @param {string} agentType @returns {string | undefined} */
  directive(agentType) {
    return this.directives.get(agentType);
  }
}
