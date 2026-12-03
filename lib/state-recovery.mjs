/** Recovery helpers for stale locks and corrupt local state files.
 * Repair never deletes data: a corrupt file is renamed aside (quarantined)
 * and a stale lock is removed only after proving its owner is dead.
 * A live owner — or an owner that cannot be determined — still blocks.
 *
 * Error classification (blocker 2): only a file that cannot be parsed or
 * fails shape validation is corruption. A missing file is empty, and any
 * other read error (EACCES, EISDIR, EIO, …) is operational: it must be
 * reported, fail closed, and must never trigger a quarantine.
 *
 * Quarantine re-validation (blocker 3): quarantineCorruptFile only renames
 * a file whose current bytes still match the corrupt bytes the caller
 * saw. Callers must hold the store's transaction lock while they read,
 * decide, and quarantine, so a concurrent repair cannot be moved aside.
 *
 * Diagnostics (blocker 6): recovery diagnostics name only the store's
 * basename, never an absolute filesystem path.
 */
import {rename,readFile,readdir} from 'node:fs/promises';
import {basename} from 'node:path';
import {randomUUID} from 'node:crypto';

// Conservative process-liveness check (same semantics as the task queue's
// worker guard): ESRCH means the process is gone; EPERM or any other error
// means it is alive or its state is uncertain, so treat it as alive.
// An invalid pid is uncertain, so it is also treated as alive (fail closed).
export function isProcessAlive(pid){
 if(!Number.isInteger(pid)||pid<=0)return true;
 try{process.kill(pid,0);return true;}
 catch(error){
  if(error&&error.code==='ESRCH')return false;
  return true;
 }
}

// True only for errors that mean the file's contents are corrupt: a JSON
// syntax error, or a shape-validation error raised by a store's load()
// (messages starting 'Invalid '). Every other error is operational.
export function isCorruptStateError(error){
 if(!error||typeof error!=='object')return false;
 if(error instanceof SyntaxError)return true;
 return typeof error.message==='string'&&error.message.startsWith('Invalid ');
}

export function classifyStateReadError(error){
 if(error&&error.code==='ENOENT')return 'missing';
 if(isCorruptStateError(error))return 'corrupt';
 return 'operational';
}

// An operational read error, rethrown without the absolute path Node puts
// in fs error messages. The original error code is preserved for callers
// that branch on it.
export function operationalReadError(file,error){
 const code=error&&typeof error.code==='string'?error.code:'EIO';
 const clean=new Error('State file '+basename(file)+' is unreadable ('+code+')');
 clean.code=code;
 return clean;
}

export function sanitizeDiagnosticPath(file){
 return basename(String(file));
}

// Quarantine a corrupt state file by renaming it aside. The original bytes
// are preserved under a `.corrupt-<timestamp>-<random>` name for inspection;
// nothing is deleted. Returns the quarantine path, or null if the file was
// already gone, or if its current bytes no longer match `expectedBytes`
// (it was repaired or replaced since the caller read it — in that case the
// new file must not be moved). Callers must hold the store's transaction
// lock across read, decide, and this call. Diagnostics name only basenames.
export async function quarantineCorruptFile(file,expectedBytes){
 const stamp=new Date().toISOString().replace(/[:.]/g,'-');
 const dest=file+'.corrupt-'+stamp+'-'+randomUUID().slice(0,8);
 if(expectedBytes!==undefined){
  let current;
  try{current=await readFile(file,'utf8');}
  catch(error){
   if(error&&error.code==='ENOENT')return null;
   throw operationalReadError(file,error);
  }
  if(current!==expectedBytes)return null;
 }
 try{
  await rename(file,dest);
 }catch(error){
  if(error&&error.code==='ENOENT')return null;
  throw operationalReadError(file,error);
 }
 process.stderr.write('OMH state: quarantined corrupt '+basename(file)+' to '+basename(dest)+'\n');
 return dest;
}

// Quarantined store files still on disk, as store basenames (no paths).
// A recovery warning must persist until the operator clears or restores
// the quarantined files, not just until the next load.
export async function listQuarantinedFiles(stateDir){
 let names;
 try{names=await readdir(stateDir);}
 catch(error){if(error&&error.code==='ENOENT')return [];throw error;}
 const found=new Set();
 for(const name of names){
  const idx=name.indexOf('.corrupt-');
  if(idx>0)found.add(name.slice(0,idx));
 }
 return [...found].sort();
}
