#!/usr/bin/env node
/**
 * OMH-Mcp — standalone MCP plugin for OpenMind Harness (OMH).
 *
 * One stdio JSON-RPC server exposing the complete OMH tool surface:
 * the 10 OMH bridge tools (tools/omh.mjs) and the 5 read-only OMJB
 * evidence tools (tools/omjb.mjs).
 *
 * Compatibility and safety rules, carried over from the harness:
 * - The OMH plugin manifest (omh-plugin.json) is validated at startup
 *   and its capabilities must match exactly the tools this server
 *   exposes; a mismatch or an invalid manifest refuses to start.
 * - Every tool result is passed through redact() before it is
 *   returned, so credentials and absolute paths never leak to a model
 *   (the #40/#43 lesson). The evidence tools additionally never
 *   select prompts, responses, notes, targets, names, or config.
 * - Read-only by default. The three consequential tools
 *   (omh_queue_read, omh_skill_propose, omh_agent_send) go through
 *   the OMH ToolPolicy ask-path and are denied unless the operator
 *   explicitly opts in with OMH_MCP_APPROVE_CONSEQUENTIAL=1.
 * - Unknown tools, bad arguments, missing state, or an unverifiable
 *   identity fail closed with an error, never a partial result.
 *
 * Environment:
 *   OMH_WORKSPACE   harness workspace root (default: current directory)
 *   OMH_STATE_DIR   harness state dir (default: <workspace>/.omh)
 *   OMJB_DB_PATH    evidence SQLite database (evidence tools report
 *                   configured:false when unset)
 *   OMJB_PYTHON     python executable for evidence queries (default python3)
 *   OMH_PLUGIN_MANIFEST  path to omh-plugin.json (default: alongside server.mjs)
 *   OMH_MCP_APPROVE_CONSEQUENTIAL=1  opt in to the three ask-path tools
 */
import {createInterface} from 'node:readline';
import {readFile} from 'node:fs/promises';
import {resolve, join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {OMH_TOOLS, validateOmhArguments, callOmhTool} from './tools/omh.mjs';
import {OMJB_TOOLS, validateOmjbArguments, queryEvidence} from './tools/omjb.mjs';
import {redact} from './lib/trace.mjs';
import {ToolPolicy} from './lib/tool-policy.mjs';

export const SERVER_NAME = 'omh-mcp';
export const SERVER_VERSION = '0.1.0';
export const PROTOCOL_VERSIONS = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];

export const TOOLS = [...OMH_TOOLS, ...OMJB_TOOLS];

// Read-only tools need no approval; the three consequential tools need
// an explicit operator opt-in (see OMH_MCP_APPROVE_CONSEQUENTIAL).
const READ_TOOLS = TOOLS.map(t => t.name).filter(name => !['omh_queue_read', 'omh_skill_propose', 'omh_agent_send'].includes(name));
const ASK_TOOLS = ['omh_queue_read', 'omh_skill_propose', 'omh_agent_send'];

const MANIFEST_NAME = /^[a-z][a-z0-9.-]{1,63}$/;
const MANIFEST_VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?$/;
// Capability names are tool names, and OMH tool names contain
// underscores (omh_status, omjb_list_runs), so the capability pattern
// allows them. Note the harness registry's own pattern
// (modules/plugin-registry.mjs) does not include underscore, so as
// written it would reject a manifest whose capabilities are tool
// names — that registry needs the same one-character fix before this
// manifest can be registered there; see README.md.
const MANIFEST_CAPABILITY = /^[a-z][a-z0-9._-]{1,63}$/;

// The OMH plugin-registry manifest rules (modules/plugin-registry.mjs):
// lowercase-dotted name, semver version, description at most 1000 chars,
// at most 100 capabilities, each a valid tool name.
export function validateManifest(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new TypeError('Invalid plugin manifest');
  const {name, version, description, capabilities} = manifest;
  if (typeof name !== 'string' || !MANIFEST_NAME.test(name)) throw new TypeError('Invalid plugin manifest name');
  if (typeof version !== 'string' || !MANIFEST_VERSION.test(version)) throw new TypeError('Invalid plugin manifest version');
  if (typeof description !== 'string' || description.length > 1000) throw new TypeError('Invalid plugin manifest description');
  if (!Array.isArray(capabilities) || capabilities.length > 100 || !capabilities.every(c => typeof c === 'string' && MANIFEST_CAPABILITY.test(c))) {
    throw new TypeError('Invalid plugin manifest capabilities');
  }
  return manifest;
}

export async function loadManifest(manifestPath) {
  const path = manifestPath ?? join(dirname(fileURLToPath(import.meta.url)), 'omh-plugin.json');
  let raw;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    throw new Error('OMH plugin manifest unreadable: ' + path + ' (' + (error.code || 'EIO') + ')');
  }
  let manifest;
  try {
    manifest = JSON.parse(raw);
  } catch {
    throw new TypeError('OMH plugin manifest is not valid JSON: ' + path);
  }
  validateManifest(manifest);
  const offered = [...new Set(manifest.capabilities)].sort();
  const actual = TOOLS.map(t => t.name).sort();
  if (JSON.stringify(offered) !== JSON.stringify(actual)) {
    throw new Error('OMH plugin manifest capabilities do not match the tools this server exposes');
  }
  return manifest;
}

export function createContext(overrides = {}) {
  const workspace = overrides.workspace ?? process.env.OMH_WORKSPACE ?? process.cwd();
  return {
    workspace: resolve(workspace),
    stateDir: resolve(overrides.stateDir ?? process.env.OMH_STATE_DIR ?? join(resolve(workspace), '.omh')),
    dbPath: overrides.dbPath ?? process.env.OMJB_DB_PATH ?? null,
    python: overrides.python ?? process.env.OMJB_PYTHON ?? 'python3',
    allowConsequential: overrides.allowConsequential ?? ['1', 'true'].includes(String(process.env.OMH_MCP_APPROVE_CONSEQUENTIAL ?? '').toLowerCase()),
  };
}

export async function callTool(name, args = {}, context = createContext()) {
  const policy = new ToolPolicy({allow: READ_TOOLS, ask: ASK_TOOLS});
  if (OMH_TOOLS.some(t => t.name === name)) {
    validateOmhArguments(name, args);
    policy.require(name, {approved: context.allowConsequential});
    return redact(await callOmhTool(name, args, context));
  }
  if (OMJB_TOOLS.some(t => t.name === name)) {
    validateOmjbArguments(name, args);
    policy.require(name, {approved: context.allowConsequential});
    return redact(await queryEvidence(name, args, context));
  }
  throw new Error('Unknown or forbidden MCP tool');
}

export async function handleRPC(msg, context = createContext()) {
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return null;
  if (!Object.hasOwn(msg, 'id')) return null;
  const id = msg.id;
  try {
    let result;
    if (msg.method === 'initialize') {
      const offered = msg.params?.protocolVersion;
      const version = PROTOCOL_VERSIONS.includes(offered) ? offered : '2025-11-25';
      result = {protocolVersion: version, capabilities: {tools: {listChanged: false}}, serverInfo: {name: SERVER_NAME, version: SERVER_VERSION}};
    } else if (msg.method === 'ping') result = {};
    else if (msg.method === 'tools/list') result = {tools: TOOLS};
    else if (msg.method === 'tools/call') {
      const {name, arguments: args = {}} = msg.params || {};
      try {
        const output = await callTool(name, args, context);
        result = {content: [{type: 'text', text: JSON.stringify(output)}], isError: false};
      } catch (e) {
        result = {content: [{type: 'text', text: String(e.message)}], isError: true};
      }
    } else return {jsonrpc: '2.0', id, error: {code: -32601, message: 'Method not found'}};
    return {jsonrpc: '2.0', id, result};
  } catch (e) {
    return {jsonrpc: '2.0', id, error: {code: -32603, message: String(e.message)}};
  }
}

if (process.argv[1] && import.meta.url === new URL('file://' + resolve(process.argv[1])).href) {
  try {
    await loadManifest(process.env.OMH_PLUGIN_MANIFEST);
  } catch (error) {
    process.stderr.write('OMH-Mcp refusing to start: ' + String(error.message) + '\n');
    process.exit(1);
  }
  const context = createContext();
  const lines = createInterface({input: process.stdin, crlfDelay: Infinity});
  for await (const line of lines) {
    if (Buffer.byteLength(line) > 65536) continue;
    try {
      const request = JSON.parse(line);
      const response = await handleRPC(request, context);
      if (response) process.stdout.write(JSON.stringify(response) + '\n');
    } catch (e) {
      process.stderr.write('OMH MCP parse error: ' + String(e.message).slice(0, 120) + '\n');
    }
  }
}
