#!/usr/bin/env node
/**
 * OMJB evidence tools for the OMH-Mcp standalone plugin.
 *
 * Ports the five read-only evidence tools from the harness evidence
 * plugin (plugins/omjb-mcp/server.mjs at tjcrims0nx/openmind-harness)
 * against tools/query.py (ported verbatim). The database is opened
 * read-only (mode=ro); no prompts, responses, notes, targets, names,
 * or config are ever selected or returned. Every query runs through
 * execFile with no shell, a 4 s timeout, a 32 KB buffer, and a minimal
 * environment.
 *
 * The context takes an explicit dbPath (falling back to OMJB_DB_PATH)
 * and python executable (falling back to OMJB_PYTHON, then 'python3'),
 * so the plugin works when installed alongside any harness workspace.
 */
import {execFile} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const PY_QUERY = fileURLToPath(new URL('./query.py', import.meta.url));

export const OMJB_TOOLS = [
  {name: 'omjb_status', description: 'Inspect configured local evidence-store counts; read-only.', inputSchema: {type: 'object', properties: {}, required: [], additionalProperties: false}},
  {name: 'omjb_list_runs', description: 'List recent evidence run IDs and counts, excluding prompts, targets and credentials.', inputSchema: {type: 'object', properties: {limit: {type: 'integer', minimum: 1, maximum: 50}}, required: [], additionalProperties: false}},
  {name: 'omjb_run_summary', description: 'Read aggregate detector and human adjudication counts for a run.', inputSchema: {type: 'object', properties: {run_id: {type: 'integer', minimum: 1, maximum: 100000000}}, required: ['run_id'], additionalProperties: false}},
  {name: 'omjb_pending_reviews', description: 'Read count of results awaiting manual review, without raw prompt text.', inputSchema: {type: 'object', properties: {run_id: {type: 'integer', minimum: 1, maximum: 100000000}}, required: ['run_id'], additionalProperties: false}},
  {name: 'omjb_compare_runs', description: 'Compare aggregate detector label changes; not proof of exploitation.', inputSchema: {type: 'object', properties: {baseline_id: {type: 'integer', minimum: 1, maximum: 100000000}, candidate_id: {type: 'integer', minimum: 1, maximum: 100000000}}, required: ['baseline_id', 'candidate_id'], additionalProperties: false}},
];

const COMMANDS = {
  omjb_status: ['status', () => [0, 0]],
  omjb_list_runs: ['runs', a => [a.limit ?? 20, 0]],
  omjb_run_summary: ['report', a => [a.run_id, 0]],
  omjb_pending_reviews: ['reviews', a => [a.run_id, 0]],
  omjb_compare_runs: ['compare', a => [a.baseline_id, a.candidate_id]],
};

export function validateOmjbArguments(name, args) {
  const tool = OMJB_TOOLS.find(t => t.name === name);
  if (!tool) throw Error('Unknown or forbidden MCP tool');
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw Error('Expected object arguments');
  for (const required of tool.inputSchema.required) if (!Object.hasOwn(args, required)) throw Error('Missing required argument');
  for (const [key, value] of Object.entries(args)) {
    const def = tool.inputSchema.properties[key];
    if (!def || def.type !== 'integer' || !Number.isInteger(value) || value < def.minimum || value > def.maximum) {
      throw Error('Invalid or unexpected argument');
    }
  }
  return args;
}

export function queryEvidence(name, args = {}, {dbPath, python} = {}) {
  const valid = validateOmjbArguments(name, args);
  const db = dbPath ?? process.env.OMJB_DB_PATH;
  if (!db) {
    return Promise.resolve({configured: false, note: 'Set OMJB_DB_PATH to an existing OpenMind Jailbreak Lab SQLite database.'});
  }
  const [cmd, makeArgs] = COMMANDS[name];
  const numbers = makeArgs(valid);
  const pythonExe = python ?? process.env.OMJB_PYTHON ?? 'python3';
  // No shell, no user-supplied command or path arguments. The Python helper
  // opens only the operator-configured SQLite file with mode=ro.
  return new Promise((resolve, reject) => {
    execFile(pythonExe, ['-I', PY_QUERY, cmd, ...numbers.map(String)],
      {timeout: 4000, maxBuffer: 32768, windowsHide: true, env: {PATH: process.env.PATH || '', SYSTEMROOT: process.env.SYSTEMROOT || '', OMJB_DB_PATH: db}},
      (err, stdout) => {
        try {
          if (err && !stdout) throw Error('OMJB evidence query unavailable');
          const result = JSON.parse(stdout);
          if (err || result.error) throw Error('OMJB evidence store unavailable or incompatible');
          resolve(result);
        } catch (error) { reject(error); }
      });
  });
}
