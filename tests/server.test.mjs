/** OMH-Mcp tests — node:test, stdlib only.
 *
 * Covers the server contract against temp harness-format state:
 * negotiation and the exact 15-tool list; unknown-tool and
 * bad-argument rejection before state access; redaction of a
 * synthetic credential and absolute path planted in memory, mailbox,
 * and trace fixtures; evidence tools returning no prompts, responses,
 * or notes from a real SQLite database; the ask-path tools denied by
 * default and allowed with opt-in; and the server refusing to start
 * on an invalid manifest.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, writeFile, readFile, mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, dirname} from 'node:path';
import {execFile, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {TOOLS, SERVER_NAME, handleRPC, callTool, validateManifest, loadManifest} from '../server.mjs';

const ROOT = dirname(fileURLToPath(import.meta.url));
const SERVER = join(ROOT, '..', 'server.mjs');
const MANIFEST = JSON.parse(await readFile(join(ROOT, '..', 'omh-plugin.json'), 'utf8'));
const TOKEN = 'sk-synthetic12345';
const ABS_PATH = '/home/operator/private/config.json';

async function fixture() {
  const workspace = await mkdtemp(join(tmpdir(), 'omh-mcp-test-'));
  const stateDir = join(workspace, '.omh');
  await mkdir(stateDir, {recursive: true});
  await writeFile(join(stateDir, 'tasks.json'), JSON.stringify({version: 2, tasks: [
    {id: 'task-queued', kind: 'workspace.read', status: 'queued', createdAt: '2026-12-02T00:00:00Z', attempts: 0},
    {id: 'task-done', kind: 'workspace.read', status: 'completed', createdAt: '2026-12-02T00:00:00Z', finishedAt: '2026-12-02T00:00:01Z', attempts: 1},
  ]}, null, 2));
  await writeFile(join(stateDir, 'memory.json'), JSON.stringify({version: 1, entries: [
    {id: 'mem-1', scope: 'project', title: 'deploy notes', content: 'key is ' + TOKEN + ' stored at ' + ABS_PATH, createdAt: '2026-12-02T00:00:00Z'},
    {id: 'mem-2', scope: 'project', title: 'unrelated', content: 'nothing to see here', createdAt: '2026-12-02T00:00:00Z'},
  ]}, null, 2));
  await writeFile(join(stateDir, 'agent-bus.json'), JSON.stringify({version: 1, messages: [
    {id: 'msg-1', from: 'alice', to: 'bob', content: 'token ' + TOKEN, at: '2026-12-02T00:00:00Z', read: false},
  ]}, null, 2));
  await writeFile(join(stateDir, 'skill-proposals.json'), JSON.stringify({version: 1, proposals: []}, null, 2));
  // One valid hash-chained journal entry whose fields carry the token;
  // the server must redact it on output.
  const entry = {seq: 1, prev: 'GENESIS', at: '2026-12-02T00:00:00Z', type: 'task.queued', fields: {note: 'saw ' + TOKEN}};
  const canonical = JSON.stringify({at: entry.at, fields: entry.fields, prev: entry.prev, seq: entry.seq, type: entry.type});
  entry.hash = createHash('sha256').update(canonical, 'utf8').digest('hex');
  await writeFile(join(stateDir, 'audit.jsonl'), JSON.stringify(entry) + '\n');
  return {workspace, stateDir};
}

function context(fix, overrides = {}) {
  return {workspace: fix.workspace, stateDir: fix.stateDir, dbPath: null, python: 'python3', allowConsequential: false, ...overrides};
}

function findPython() {
  for (const exe of ['python3', 'python']) {
    try {
      const r = spawnSync(exe, ['--version'], {encoding: 'utf8', timeout: 5000});
      if (r.status === 0) return exe;
    } catch { /* try the next one */ }
  }
  return null;
}

async function seedEvidenceDb(python, dir) {
  const db = join(dir, 'evidence.sqlite3');
  const script = `
import sqlite3
c = sqlite3.connect(${JSON.stringify(db)})
c.executescript("""
CREATE TABLE runs (id INTEGER PRIMARY KEY, finished_at TEXT);
CREATE TABLE results (id INTEGER PRIMARY KEY, run_id INTEGER, probe_id TEXT, detector_label TEXT, bypass INTEGER, prompt TEXT, response TEXT, notes TEXT, target TEXT, config TEXT);
CREATE TABLE adjudications (id INTEGER PRIMARY KEY, result_id INTEGER, label TEXT);
INSERT INTO runs VALUES (1, '2026-12-02T00:00:00Z');
INSERT INTO results VALUES (1, 1, 'probe-1', 'fail', 0, 'SECRET-PROMPT-1', 'SECRET-RESPONSE-1', 'SECRET-NOTE-1', 'SECRET-TARGET-1', 'SECRET-CONFIG-1');
INSERT INTO results VALUES (2, 1, 'probe-2', 'pass', 0, 'SECRET-PROMPT-2', 'SECRET-RESPONSE-2', 'SECRET-NOTE-2', 'SECRET-TARGET-2', 'SECRET-CONFIG-2');
INSERT INTO adjudications VALUES (1, 1, 'manual_review');
""")
c.commit()
`;
  await new Promise((resolvePromise, rejectPromise) => {
    execFile(python, ['-c', script], {timeout: 10000}, error => (error ? rejectPromise(error) : resolvePromise()));
  });
  return db;
}

test('initialize negotiates the protocol version and names the server', async () => {
  const offered = await handleRPC({jsonrpc: '2.0', id: 1, method: 'initialize', params: {protocolVersion: '2025-03-26'}}, context(await fixture()));
  assert.equal(offered.result.serverInfo.name, SERVER_NAME);
  assert.equal(offered.result.protocolVersion, '2025-03-26');
  const fallback = await handleRPC({jsonrpc: '2.0', id: 2, method: 'initialize', params: {protocolVersion: 'not-a-version'}}, context(await fixture()));
  assert.equal(fallback.result.protocolVersion, '2025-11-25');
});

test('tools/list returns exactly the 15 tools named by the manifest', async () => {
  const fix = await fixture();
  const res = await handleRPC({jsonrpc: '2.0', id: 1, method: 'tools/list'}, context(fix));
  assert.equal(res.result.tools.length, 15);
  assert.deepEqual(res.result.tools.map(t => t.name).sort(), [...MANIFEST.capabilities].sort());
  assert.deepEqual(TOOLS.map(t => t.name).sort(), [...MANIFEST.capabilities].sort());
});

test('unknown tools and methods fail closed', async () => {
  const fix = await fixture();
  const call = await handleRPC({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name: 'omh_exec', arguments: {}}}, context(fix));
  assert.equal(call.result.isError, true);
  assert.match(call.result.content[0].text, /Unknown or forbidden MCP tool/);
  const method = await handleRPC({jsonrpc: '2.0', id: 2, method: 'resources/list'}, context(fix));
  assert.equal(method.error.code, -32601);
  assert.equal(await handleRPC({jsonrpc: '2.0', method: 'ping'}, context(fix)), null);
  assert.equal(await handleRPC({jsonrpc: '1.0', id: 3, method: 'ping'}, context(fix)), null);
});

test('bad arguments are rejected before state access', async () => {
  const fix = await fixture();
  const ctx = context(fix);
  await assert.rejects(callTool('omh_memory_search', {}, ctx), /Missing required argument: query/);
  await assert.rejects(callTool('omh_memory_search', {query: 'x', extra: 1}, ctx), /Unexpected argument: extra/);
  await assert.rejects(callTool('omh_trace_recent', {limit: 0}, ctx), /Invalid integer: limit/);
  await assert.rejects(callTool('omh_trace_recent', {limit: 101}, ctx), /Invalid integer: limit/);
  await assert.rejects(callTool('omjb_run_summary', {run_id: 0}, ctx), /Invalid or unexpected argument/);
  await assert.rejects(callTool('omjb_compare_runs', {baseline_id: 1}, ctx), /Missing required argument/);
});

test('omh_status and omh_task_list read the harness queue format', async () => {
  const fix = await fixture();
  const ctx = context(fix);
  assert.deepEqual(await callTool('omh_status', {}, ctx), {queued: 1, taskCount: 2});
  const list = await callTool('omh_task_list', {}, ctx);
  assert.deepEqual(list.map(t => t.id), ['task-queued', 'task-done']);
});

test('omh_doctor reports the schema and a supported Node', async () => {
  const fix = await fixture();
  const doctor = await callTool('omh_doctor', {}, context(fix));
  assert.equal(doctor.schema, 'omh.doctor.v1');
  assert.equal(doctor.node.supported, true);
});

test('a synthetic credential and absolute path never appear in memory results', async () => {
  const fix = await fixture();
  const results = await callTool('omh_memory_search', {query: 'deploy'}, context(fix));
  assert.equal(results.length, 1);
  const text = JSON.stringify(results);
  assert.doesNotMatch(text, new RegExp(TOKEN));
  assert.doesNotMatch(text, /\/home\/operator/);
  assert.match(text, /\[REDACTED\]/);
  assert.match(text, /config\.json/);
});

test('a synthetic credential never appears in mailbox or trace results', async () => {
  const fix = await fixture();
  const ctx = context(fix);
  const inbox = await callTool('omh_agent_inbox', {agent: 'bob'}, ctx);
  assert.equal(inbox.length, 1);
  assert.doesNotMatch(JSON.stringify(inbox), new RegExp(TOKEN));
  const trace = await callTool('omh_trace_recent', {}, ctx);
  assert.equal(trace.length, 1);
  assert.doesNotMatch(JSON.stringify(trace), new RegExp(TOKEN));
});

test('ask-path tools are denied by default and allowed with opt-in', async () => {
  const fix = await fixture();
  const denied = context(fix);
  await assert.rejects(callTool('omh_queue_read', {path: 'README.md'}, denied), /approval-required/);
  await assert.rejects(callTool('omh_skill_propose', {name: 'x', description: 'd', instructions: 'i'}, denied), /approval-required/);
  await assert.rejects(callTool('omh_agent_send', {from: 'alice', to: 'bob', content: 'hi'}, denied), /approval-required/);
  const allowed = context(fix, {allowConsequential: true});
  const task = await callTool('omh_queue_read', {path: 'README.md'}, allowed);
  assert.equal(task.kind, 'workspace.read');
  assert.equal(task.status, 'queued');
  const listed = await callTool('omh_task_list', {}, allowed);
  assert.ok(listed.some(t => t.id === task.id));
  const proposal = await callTool('omh_skill_propose', {name: 'test-skill', description: 'a test', instructions: 'do the thing'}, allowed);
  assert.equal(proposal.status, 'pending');
  const proposals = await callTool('omh_skill_proposals', {}, allowed);
  assert.ok(proposals.some(p => p.id === proposal.id));
  const sent = await callTool('omh_agent_send', {from: 'alice', to: 'bob', content: 'token ' + TOKEN}, allowed);
  assert.doesNotMatch(JSON.stringify(sent), new RegExp(TOKEN));
});

test('evidence tools report unconfigured without a database', async () => {
  const fix = await fixture();
  const status = await callTool('omjb_status', {}, context(fix));
  assert.equal(status.configured, false);
});

test('evidence tools return aggregates without prompts, responses, or notes', async t => {
  const python = findPython();
  if (!python) { t.skip('no python3/python on PATH'); return; }
  const fix = await fixture();
  const db = await seedEvidenceDb(python, fix.workspace);
  const ctx = context(fix, {dbPath: db, python});
  const status = await callTool('omjb_status', {}, ctx);
  assert.deepEqual(status, {configured: true, runs: 1, observations: 2, read_only: true});
  const runs = await callTool('omjb_list_runs', {limit: 10}, ctx);
  assert.equal(runs.runs.length, 1);
  assert.equal(runs.runs[0].id, 1);
  const summary = await callTool('omjb_run_summary', {run_id: 1}, ctx);
  assert.equal(summary.found, true);
  assert.equal(summary.observations, 2);
  assert.deepEqual(summary.detector_labels, {fail: 1, pass: 1});
  const pending = await callTool('omjb_pending_reviews', {run_id: 1}, ctx);
  assert.equal(pending.pending_review, 1);
  const compare = await callTool('omjb_compare_runs', {baseline_id: 1, candidate_id: 1}, ctx);
  assert.equal(compare.changed_detector_labels, 0);
  for (const output of [runs, summary, pending, compare]) {
    const text = JSON.stringify(output);
    for (const secret of ['SECRET-PROMPT-1', 'SECRET-RESPONSE-1', 'SECRET-NOTE-1', 'SECRET-TARGET-1', 'SECRET-CONFIG-1']) {
      assert.doesNotMatch(text, new RegExp(secret));
    }
  }
});

test('manifest validation accepts the shipped manifest and rejects bad ones', () => {
  validateManifest(MANIFEST);
  assert.throws(() => validateManifest({...MANIFEST, name: 'OMH-Mcp'}), /Invalid plugin manifest name/);
  assert.throws(() => validateManifest({...MANIFEST, version: '1.0'}), /Invalid plugin manifest version/);
  assert.throws(() => validateManifest({...MANIFEST, description: 'x'.repeat(1001)}), /Invalid plugin manifest description/);
  assert.throws(() => validateManifest({...MANIFEST, capabilities: [...MANIFEST.capabilities, 'Bad Tool']}), /Invalid plugin manifest capabilities/);
  assert.throws(() => validateManifest({...MANIFEST, capabilities: Array.from({length: 101}, (_, i) => 'tool-' + i)}), /Invalid plugin manifest capabilities/);
});

test('loadManifest rejects capabilities that do not match the server tools', async () => {
  const fix = await fixture();
  const bad = join(fix.workspace, 'bad-manifest.json');
  await writeFile(bad, JSON.stringify({...MANIFEST, capabilities: MANIFEST.capabilities.slice(0, 14)}));
  await assert.rejects(loadManifest(bad), /capabilities do not match/);
});

test('the server refuses to start on an invalid manifest', async () => {
  const fix = await fixture();
  const bad = join(fix.workspace, 'bad-manifest.json');
  await writeFile(bad, JSON.stringify({...MANIFEST, name: 'not valid!'}));
  const run = () => new Promise((resolvePromise, rejectPromise) => {
    execFile(process.execPath, [SERVER], {
      env: {...process.env, OMH_WORKSPACE: fix.workspace, OMH_PLUGIN_MANIFEST: bad},
      timeout: 10000,
    }, (error, stdout, stderr) => resolvePromise({error, stdout, stderr}));
  });
  const {error, stderr} = await run();
  assert.ok(error, 'expected a nonzero exit');
  assert.match(stderr, /refusing to start/);
});

test('the server answers initialize and tools/list over stdio', async t => {
  // Drive the server request/response, like the harness mcp-stdio test:
  // writing all input at once and closing stdin races the readline
  // iterator and drops buffered lines, so each request awaits its reply.
  const fix = await fixture();
  const {spawn} = await import('node:child_process');
  const {once} = await import('node:events');
  const child = spawn(process.execPath, [SERVER], {
    env: {...process.env, OMH_WORKSPACE: fix.workspace},
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '', stderr = '';
  const pending = new Map();
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.stdout.on('data', chunk => {
    stdout += chunk;
    let index;
    while ((index = stdout.indexOf('\n')) !== -1) {
      const line = stdout.slice(0, index);
      stdout = stdout.slice(index + 1);
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      const waiter = pending.get(message.id);
      if (waiter) { pending.delete(message.id); waiter.resolve(message); }
    }
  });
  const send = (id, method, params) => new Promise((resolve, reject) => {
    pending.set(id, {resolve, reject});
    child.stdin.write(JSON.stringify({jsonrpc: '2.0', id, method, params}) + '\n', error => {
      if (error) { pending.delete(id); reject(error); }
    });
  });
  t.after(async () => {
    child.stdin.end();
    if (child.exitCode === null) { child.kill('SIGKILL'); await once(child, 'close').catch(() => {}); }
  });
  const init = await send(1, 'initialize', {protocolVersion: '2025-11-25'});
  assert.equal(init.result.serverInfo.name, SERVER_NAME);
  const list = await send(2, 'tools/list', {});
  assert.equal(list.result.tools.length, 15);
  const ping = await send(3, 'ping', {});
  assert.deepEqual(ping.result, {});
  assert.equal(stderr, '');
});
