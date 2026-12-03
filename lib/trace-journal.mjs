/** Persistent trace journal for OMH runner; opt-in, newline-delimited, hash-chained.
 * Every recorded entry carries a contiguous sequence number, a link to the
 * previous entry's hash, and a SHA-256 hash over its own contents, so
 * verify() detects altered, deleted-from-the-middle, duplicated, or
 * reordered entries among the records present. Deleting entries from the
 * tail leaves a valid prefix that still verifies, and a missing journal
 * reports as missing rather than as a verified empty chain; detecting a
 * deleted tail would require an independently trusted checkpoint holding
 * the expected sequence number and hash. Concurrent writers are serialized
 * under one cross-process lock, so each record appears exactly once in a
 * single chain with consecutive sequence numbers. The chain is
 * tamper-evident, not authenticated: anyone with write access to the
 * journal file can recompute it, so it detects accidental corruption
 * and silent edits, not a knowledgeable rewrite of the whole file. Entries
 * written before chaining (no seq/hash/prev) are reported as legacy and
 * never silently trusted; a chained entry anchors to the legacy tail it
 * follows, so altering that tail breaks the anchor. */
import {mkdir,appendFile,readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {dirname,basename} from 'node:path';
import {redact} from './trace.mjs';
import {withStateLock} from './state-lock.mjs';
const TYPES=new Set(['task.queued','task.started','task.finished','workflow.started','workflow.finished','sandbox.denied','memory.updated','skill.published','agent.event']);
// Cap preserved corrupt lines in memory so one huge corrupt file cannot
// grow the journal unboundedly; the count is still exact and the lines
// themselves remain on disk in the journal file.
const MAX_PRESERVED_CORRUPT_LINES=100;
const GENESIS='GENESIS';
const sha256=text=>createHash('sha256').update(text,'utf8').digest('hex');
// Canonical JSON: sorted keys, recursive, so verification does not depend
// on key order in the file. Undefined values are dropped, as JSON does.
const stableStringify=value=>{
 if(value===null||typeof value!=='object')return JSON.stringify(value);
 if(Array.isArray(value))return '['+value.map(v=>stableStringify(v)??'null').join(',')+']';
 return '{'+Object.keys(value).sort().filter(k=>value[k]!==undefined).map(k=>JSON.stringify(k)+':'+stableStringify(value[k])).join(',')+'}';
};
const entryHash=({seq,at,type,fields,prev})=>sha256(stableStringify({seq,at,type,fields,prev}));
const isChained=e=>e&&typeof e==='object'&&!Array.isArray(e)&&Number.isInteger(e.seq)&&typeof e.hash==='string'&&typeof e.prev==='string';
const isLegacy=e=>e&&typeof e==='object'&&!Array.isArray(e)&&e.seq===undefined&&e.hash===undefined&&e.prev===undefined;
const emptyVerification=()=>({ok:true,total:0,chained:0,legacy:0,firstSeq:null,lastSeq:null,issues:[]});
const missingVerification=()=>({ok:false,missing:true,total:0,chained:0,legacy:0,firstSeq:null,lastSeq:null,issues:[{line:null,seq:null,reason:'missing-journal'}]});
// One file read decides everything about the journal's presence and
// contents. A separate existence check before the read would race: if
// the file disappeared between the two calls, a missing journal would
// be misread as a present, empty one and verify as ok.
async function readJournal(file){
 let raw;
 try{raw=await readFile(file,'utf8');}
 catch(e){if(e.code==='ENOENT')return {lines:[],missing:true,endsWithNewline:true};throw e;}
 return {lines:raw.trim().split('\n').filter(Boolean),missing:false,endsWithNewline:raw.length===0||raw.endsWith('\n')};
}
// Verify raw journal lines. `anchor` is the prev value the next chained
// entry must carry: GENESIS, the previous chained entry's hash, or the
// SHA-256 of the previous legacy line (which anchors the chain to it).
// A corrupt line leaves the anchor unchanged: the chain around preserved
// corrupt evidence still verifies, and the line itself is reported.
function inspect(lines){
 const result=emptyVerification();result.total=lines.length;
 let anchor=GENESIS,expectedSeq=1;
 for(let i=0;i<lines.length;i++){
  const raw=lines[i];let entry;
  try{entry=JSON.parse(raw);}catch{result.issues.push({line:i+1,seq:null,reason:'invalid-json'});continue;}
  if(!entry||typeof entry!=='object'||Array.isArray(entry)){result.issues.push({line:i+1,seq:null,reason:'invalid-json'});continue;}
  if(isLegacy(entry)){result.legacy++;result.issues.push({line:i+1,seq:null,reason:'legacy-entry'});anchor=sha256(raw);continue;}
  if(!isChained(entry)){result.issues.push({line:i+1,seq:typeof entry.seq==='number'?entry.seq:null,reason:'missing-field'});anchor=typeof entry.hash==='string'?entry.hash:sha256(raw);continue;}
  result.chained++;
  if(result.firstSeq===null)result.firstSeq=entry.seq;
  result.lastSeq=entry.seq;
  if(entry.seq!==expectedSeq)result.issues.push({line:i+1,seq:entry.seq,reason:'sequence-gap'});
  expectedSeq=entry.seq+1;
  if(entry.prev!==anchor)result.issues.push({line:i+1,seq:entry.seq,reason:'prev-mismatch'});
  if(typeof entry.at!=='string'||typeof entry.type!=='string'||!('fields' in entry))result.issues.push({line:i+1,seq:entry.seq,reason:'missing-field'});
  else if(entry.hash!==entryHash(entry))result.issues.push({line:i+1,seq:entry.seq,reason:'hash-mismatch'});
  anchor=entry.hash;
 }
 result.ok=result.issues.length===0;
 return result;
}

export class TraceJournal {
 constructor(file,{enabled=false}={}){this.file=file;this.enabled=enabled;this.degraded=false;this.skipped=0;this.skippedLines=[];this.totalLines=0;this.verification=emptyVerification();}
 async record(type,fields={}){
  if(!TYPES.has(type))throw new TypeError('Unknown event');
  if(!this.enabled)return false;
  // The tail read and the append are one step under the journal's
  // cross-process lock: two writers (CLI and daemon) can otherwise read
  // the same tail and append records with the same sequence number and
  // previous hash, forking the chain. The lock is bounded and fail-closed
  // (see state-lock.mjs): a stuck lock refuses rather than silently
  // forking the chain, and a stale lock needs operator review.
  return withStateLock(this.file,async()=>{
   // Resume the chain from the file: a fresh instance is created per CLI /
   // daemon invocation, so the head (last seq + hash) must come from disk.
   // A tail that cannot be parsed — or a partial entry with no trustworthy
   // seq — has no chain head: refuse to append rather than bury the break.
   // The daemon logs this refusal and keeps running; the CLI fails closed
   // and the task stays queued until the operator inspects the journal.
   const {lines,endsWithNewline}=await readJournal(this.file);
   let seq=1,prev=GENESIS;
   if(lines.length){
    const raw=lines[lines.length-1];let tail;
    try{tail=JSON.parse(raw);}catch{throw new Error('OMH audit journal tail is corrupt; refusing to append ('+basename(this.file)+')');}
    if(isLegacy(tail))prev=sha256(raw);
    else if(isChained(tail)){seq=tail.seq+1;prev=tail.hash;}
    else throw new Error('OMH audit journal tail is corrupt; refusing to append ('+basename(this.file)+')');
   }
   const at=new Date().toISOString();
   const entry={seq,prev,at,type,fields:redact(fields)};
   entry.hash=entryHash(entry);
   await mkdir(dirname(this.file),{recursive:true});
   // A valid final record missing its terminating newline would be
   // corrupted by a direct append: the two JSON objects would land on
   // one line. Terminate the tail first so both records stay on
   // separate lines. (A corrupt or unparseable tail still refuses
   // above, before any write.)
   const prefix=endsWithNewline?'':'\n';
   await appendFile(this.file,prefix+JSON.stringify(entry)+'\n',{mode:0o600});
   return true;
  });
 }
 // Read the journal, preserving corrupt lines as evidence instead of
 // silently dropping them: they stay in the file, and this instance
 // records how many were skipped and (up to the cap) their raw text.
 // auditIntegrity() reports the degraded state to callers.
 async read({limit=100}={}){
  if(!Number.isInteger(limit)||limit<1||limit>10000)throw new RangeError('Invalid limit');
  const {lines,missing}=await readJournal(this.file);
  this.totalLines=lines.length;
  this.skipped=0;this.skippedLines=[];
  const entries=[];
  for(const line of lines){
   try{entries.push(JSON.parse(line));}
   catch{
    this.skipped++;
    if(this.skippedLines.length<MAX_PRESERVED_CORRUPT_LINES)this.skippedLines.push(line);
   }
  }
  this.degraded=this.skipped>0;
  if(this.degraded)process.stderr.write('OMH audit: skipped '+this.skipped+' corrupt line(s) in '+basename(this.file)+'; audit integrity is degraded\n');
  this.verification=missing?missingVerification():inspect(lines);
  // Legacy entries are an expected transitional state (reported by verify()
  // and auditIntegrity), so only actual tampering, gaps, or corruption
  // warn here. A missing journal is absence, not tampering, so it does
  // not warn either.
  if(!missing&&this.verification.issues.some(i=>i.reason!=='legacy-entry'))process.stderr.write('OMH audit: journal verification failed in '+basename(this.file)+'; run trace:verify for details\n');
  return entries.slice(-limit);
 }
 // Verify the whole journal without returning entries. A missing journal
 // reports as missing, not as a verified empty chain; any other read
 // error propagates.
 async verify(){
  const {lines,missing}=await readJournal(this.file);
  this.verification=missing?missingVerification():inspect(lines);
  return this.verification;
 }
 auditIntegrity(){return {degraded:this.degraded,skipped:this.skipped,total:this.totalLines,skippedLines:[...this.skippedLines],chain:{...this.verification,issues:this.verification.issues.map(i=>({...i}))}};}
}
