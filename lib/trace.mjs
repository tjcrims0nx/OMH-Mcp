/** OMH trace utilities: bounded, redacted, explicit opt-in recording. */
const SECRET_KEY = /(?:authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret|cookie)/i;
const TOKEN = /\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{12,}|Bearer\s+\S+)\b/gi;
// Absolute filesystem paths in diagnostics leak the operator's directory
// layout. Strip them to the basename, matching the state-recovery
// convention. A slash preceded by a word character, a colon, or another
// slash (as in https://… or a /v1/… URL path) is not the start of a
// filesystem path, so URLs are preserved. A drive letter preceded by a
// letter or digit (as in the "s:" of https:) is not a Windows path.
// A space is part of a segment only when another filename character
// follows it, so a trailing word after the path is not swallowed:
// directory segments (followed by a separator) may contain spaces, and
// the final segment may contain a space only when it ends in a file
// extension, so "/tmp/my dir/secret file.txt" keeps its filename while
// "file.txt failed" leaves "failed" alone.
// Segment characters are Unicode letters, numbers, and combining marks,
// plus the punctuation ordinary in directory names (@ + ~ % , = ! $ & ' ( )
// [ ] { }), so a non-ASCII name such as José — composed or decomposed —
// and an email-style directory such as name@example.com do not cut a path
// short and leak the account name.
// Windows UNC paths (\\server\share\…) are stripped to the basename too.
const ABS_PATH = /(?<![\w:/])(\/(?:[\p{L}\p{N}\p{M}._\-@+~%,=!$&'()\[\]{}]+(?: [\p{L}\p{N}\p{M}._\-@+~%,=!$&'()\[\]{}]+)*\/)*(?:[\p{L}\p{N}\p{M}._\-@+~%,=!$&'()\[\]{}]+(?: [\p{L}\p{N}\p{M}._\-@+~%,=!$&'()\[\]{}]+)*\.[\p{L}\p{N}\p{M}]+|[\p{L}\p{N}\p{M}._\-@+~%,=!$&'()\[\]{}]+))/gu;
const WIN_PATH = /(?<![A-Za-z0-9])([A-Za-z]:[\\/](?:[\p{L}\p{N}\p{M}._\-@+~%,=!$&'()\[\]{}]+(?: [\p{L}\p{N}\p{M}._\-@+~%,=!$&'()\[\]{}]+)*[\\/])*(?:[\p{L}\p{N}\p{M}._\-@+~%,=!$&'()\[\]{}]+(?: [\p{L}\p{N}\p{M}._\-@+~%,=!$&'()\[\]{}]+)*\.[\p{L}\p{N}\p{M}]+|[\p{L}\p{N}\p{M}._\-@+~%,=!$&'()\[\]{}]+))/gu;
const UNC_PATH = /(?<!\\)(\\\\(?:[\p{L}\p{N}\p{M}._\-@+~%,=!$&'()\[\]{}]+(?: [\p{L}\p{N}\p{M}._\-@+~%,=!$&'()\[\]{}]+)*\\)*(?:[\p{L}\p{N}\p{M}._\-@+~%,=!$&'()\[\]{}]+(?: [\p{L}\p{N}\p{M}._\-@+~%,=!$&'()\[\]{}]+)*\.[\p{L}\p{N}\p{M}]+|[\p{L}\p{N}\p{M}._\-@+~%,=!$&'()\[\]{}]+))/gu;
function pathBasename(path) {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : path;
}
function stripPaths(value) {
  return value.replace(UNC_PATH, pathBasename).replace(WIN_PATH, pathBasename).replace(ABS_PATH, pathBasename);
}
export function redact(value, depth = 0) {
  if (depth > 12) return '[TRUNCATED]';
  if (typeof value === 'string') return stripPaths(value.replace(TOKEN, '[REDACTED]'));
  if (Array.isArray(value)) return value.map(v => redact(v, depth + 1));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k,v]) => [k, SECRET_KEY.test(k) ? '[REDACTED]' : redact(v, depth + 1)]));
  return value;
}
// Format an error for a diagnostic. When the error carries a filesystem
// `path`, build the message from structured fields — the error code, the
// syscall, and only the basename of the path — so no directory layout
// ever reaches the free-text redactor. The formatted diagnostic is then
// passed through redact() so a token-like basename (a credential used as
// a filename) is masked as [REDACTED] while the code and syscall stay
// actionable. Otherwise redact the message.
// The structured path does not depend on redact() for the basename: a
// path the regex cannot match (a decomposed name, an email-style
// directory) still reduces to its basename here, because the basename
// comes from the error object itself, not from pattern-matching its
// message.
export function errorDiagnostic(error) {
  if (error && typeof error.path === 'string' && error.path) {
    const code = error.code || error.name || 'Error';
    const action = error.syscall ? error.syscall + ' ' : '';
    return redact(`${code}: ${action}${pathBasename(error.path)}`);
  }
  return redact(error?.message ?? String(error));
}
const ALLOWED = new Set(['turn.started','turn.completed','tool.requested','tool.completed','tool.denied','agent.delegated','agent.completed','task.failed']);
export class TraceBuffer {
  #events = [];
  constructor({capacity = 500, enabled = false} = {}) {
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > 10000) throw new RangeError('Invalid capacity');
    this.capacity = capacity;
    this.enabled = enabled;
  }
  record(type, data = {}) {
    if (!ALLOWED.has(type)) throw new TypeError('Unknown trace event');
    if (!this.enabled) return null;
    const event = Object.freeze({type, at: new Date().toISOString(), data: redact(data)});
    this.#events.push(event);
    if (this.#events.length > this.capacity) this.#events.shift();
    return event;
  }
  list() { return structuredClone(this.#events); }
  clear() { this.#events = []; }
  exportJSON() { return JSON.stringify({schema: 'omh.trace.v1', events: this.list()}); }
}
