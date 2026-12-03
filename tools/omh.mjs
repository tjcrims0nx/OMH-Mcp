#!/usr/bin/env node
/**
 * OMH bridge tools for the OMH-Mcp standalone plugin.
 *
 * Ports the ten read-mostly tools from the harness bridge
 * (scripts/omh-mcp.mjs at tjcrims0nx/openmind-harness) against the
 * vendored stores in ../lib. Every tool takes an explicit context
 * {workspace, stateDir} — the plugin never assumes a fixed layout, so
 * it works when installed alongside any harness workspace.
 *
 * The plugin never executes queued tasks: omh_queue_read only enqueues
 * a workspace.read task for the harness daemon to process. The
 * workspace.read handler below exists so the queue accepts the kind,
 * and ports the harness path validation (workspace containment,
 * symlink-escape and sensitive-path denial) verbatim in spirit; it is
 * never invoked by this plugin.
 */
import {readFile, writeFile, mkdir, realpath} from 'node:fs/promises';
import {resolve, dirname, basename, sep, join} from 'node:path';
import {TaskQueue} from '../lib/task-queue.mjs';
import {MemoryStore} from '../lib/memory.mjs';
import {redact} from '../lib/trace.mjs';
import {TraceJournal} from '../lib/trace-journal.mjs';
import {SkillProposalStore} from '../lib/skill-proposals.mjs';
import {AgentBus} from '../lib/agent-bus.mjs';
import {diagnose} from '../lib/doctor.mjs';
import {ToolPolicy} from '../lib/tool-policy.mjs';

const spec = (name, description, properties, required = []) => ({name, description, inputSchema: {type: 'object', properties, required, additionalProperties: false}});
const str = {type: 'string'};

export const OMH_TOOLS = [
  spec('omh_status', 'Read OMH task status.', {}),
  spec('omh_doctor', 'Check runtime prerequisites and whether Linux sandbox isolation works; does not execute user-provided commands.', {}),
  spec('omh_memory_search', 'Search approved, scoped OMH memory.', {query: str, scope: str}, ['query']),
  spec('omh_task_list', 'List queued OMH tasks and their statuses.', {}),
  spec('omh_queue_read', 'Queue a read-only workspace inspection task. A trusted worker processes it.', {path: str}, ['path']),
  spec('omh_trace_recent', 'Read redacted OMH trace summaries.', {limit: {type: 'integer', minimum: 1, maximum: 100}}),
  spec('omh_skill_propose', 'Propose a skill for human review; does not publish it.', {name: str, description: str, instructions: str, evidence: str}, ['name', 'description', 'instructions']),
  spec('omh_skill_proposals', 'List pending and reviewed skill proposals.', {}),
  spec('omh_agent_send', 'Send an informational agent mailbox message.', {from: str, to: str, content: str}, ['from', 'to', 'content']),
  spec('omh_agent_inbox', 'Read mailbox messages addressed to an agent.', {agent: str}, ['agent']),
];

// --- Workspace.read handler (ported from the harness queue handlers) ---
// The harness TaskQueue only accepts kinds present in the handlers map,
// so omh_queue_read needs a real workspace.read entry. This port keeps
// the harness containment rules: paths must stay inside the workspace,
// symlinks must not escape it, sensitive paths are denied, and runtime
// state paths are denied. It is never executed by this plugin.
const SENSITIVE = /^(?:\.omh|\.git|\.env(?:\..*)?|\.ssh|\.gnupg|\.npmrc|auth\.json|credentials(?:\..*)?|id_[^/]+)$/i;
function denySensitivePath(root, path) {
  if (path.slice(root.length).split(sep).some(part => SENSITIVE.test(part) || /\.(?:pem|key|p12)$/i.test(part))) {
    throw new Error('Sensitive path denied');
  }
}
const rootPath = (root, relative = '') => {
  if (typeof relative !== 'string' || relative.includes('\0')) throw new TypeError('Invalid path');
  const path = resolve(root, relative);
  if (path !== root && !path.startsWith(root + sep)) throw new Error('Path escapes workspace');
  denySensitivePath(root, path);
  return path;
};
function makeReadHandler(workspace, stateDir) {
  const root = resolve(workspace);
  const configuredState = stateDir && resolve(stateDir);
  const policy = new ToolPolicy({allow: ['workspace.read'], ask: []});
  const verified = async (path, existing = false) => {
    const rootReal = await realpath(root);
    const target = await realpath(existing ? path : dirname(path));
    if (target !== rootReal && !target.startsWith(rootReal + sep)) throw new Error('Symlink escapes workspace');
    denySensitivePath(rootReal, target);
    const resolved = existing ? target : join(target, basename(path));
    if (configuredState) {
      const stateReal = await realpath(configuredState).catch(error => {
        if (error.code === 'ENOENT') return configuredState;
        throw error;
      });
      if ((stateReal === rootReal || stateReal.startsWith(rootReal + sep)) &&
          (resolved === stateReal || resolved.startsWith(stateReal + sep))) {
        throw new Error('Runtime state path denied');
      }
    }
    return resolved;
  };
  return async ({path}) => {
    policy.require('workspace.read');
    const p = await verified(rootPath(root, path), true);
    const data = await readFile(p, 'utf8');
    if (data.length > 100000) throw Error('File too large');
    return data;
  };
}

export function validateOmhArguments(name, args) {
  const tool = OMH_TOOLS.find(item => item.name === name);
  if (!tool) throw new Error('Unknown or forbidden MCP tool');
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new TypeError('Arguments must be an object');
  const schema = tool.inputSchema;
  for (const key of schema.required) if (!Object.hasOwn(args, key)) throw new TypeError('Missing required argument: ' + key);
  for (const [key, value] of Object.entries(args)) {
    const property = schema.properties[key];
    if (!property) throw new TypeError('Unexpected argument: ' + key);
    if (property.type === 'string' && typeof value !== 'string') throw new TypeError('Expected string: ' + key);
    if (property.type === 'integer' && (!Number.isInteger(value) || (property.minimum !== undefined && value < property.minimum) || (property.maximum !== undefined && value > property.maximum))) throw new TypeError('Invalid integer: ' + key);
  }
}

export async function callOmhTool(name, args = {}, {workspace, stateDir} = {}) {
  validateOmhArguments(name, args);
  const root = resolve(workspace || process.cwd());
  const state = resolve(stateDir || join(root, '.omh'));
  const queue = await new TaskQueue(join(state, 'tasks.json'), {'workspace.read': makeReadHandler(root, state)}).load();
  switch (name) {
    case 'omh_status': return {queued: queue.list().filter(x => x.status === 'queued').length, taskCount: queue.list().length};
    case 'omh_doctor': return diagnose();
    case 'omh_memory_search': {
      const memory = await new MemoryStore(join(state, 'memory.json')).load();
      return redact(memory.search(args.query, {scope: args.scope || 'project'}));
    }
    case 'omh_task_list': return queue.list().map(({id, kind, status, createdAt, finishedAt}) => ({id, kind, status, createdAt, finishedAt}));
    case 'omh_queue_read': return queue.enqueue('workspace.read', {path: args.path});
    case 'omh_trace_recent': return (await new TraceJournal(join(state, 'audit.jsonl')).read({limit: args.limit || 20}));
    case 'omh_skill_propose': return (await new SkillProposalStore(join(state, 'skill-proposals.json')).load()).propose(args);
    case 'omh_skill_proposals': return (await new SkillProposalStore(join(state, 'skill-proposals.json')).load()).list();
    case 'omh_agent_send': {
      const bus = await new AgentBus(join(state, 'agent-bus.json')).load();
      return redact(await bus.send(args));
    }
    case 'omh_agent_inbox': {
      const bus = await new AgentBus(join(state, 'agent-bus.json')).load();
      return redact(bus.inbox(args.agent));
    }
    default: throw new Error('Unknown or forbidden MCP tool');
  }
}
