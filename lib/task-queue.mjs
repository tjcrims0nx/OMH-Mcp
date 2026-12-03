/** Durable, single-executor-per-task queue with atomic file locks. */
import {readFile,writeFile,rename,mkdir,open,rm,stat} from 'node:fs/promises';
import {dirname,basename} from 'node:path';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {quarantineCorruptFile,isCorruptStateError,operationalReadError,isProcessAlive} from './state-recovery.mjs';
const STATES=new Set(['queued','running','completed','failed','cancelled']);
// Queue file format version. Files written by this version carry 2;
// a file with version 1 (or no version) was written before approval
// stripping, so its tasks may carry baked-in approval flags.
const QUEUE_VERSION=2;
const STALE_MS=15*60*1000;
const ABANDONED_MS=60*60*1000;
const CANCELLATION_POLL_MS=250;
const DEFAULT_MAX_ATTEMPTS=3;
export class TaskQueue {
 constructor(file,handlers={},{leaseRefreshMs=60000}={}){
  if(typeof file!=='string'||!file)throw TypeError('File required');
  if(!Number.isInteger(leaseRefreshMs)||leaseRefreshMs<1)throw TypeError('Invalid lease refresh interval');
  this.file=file;this.handlers=handlers;this.leaseRefreshMs=leaseRefreshMs;this.tasks=[];this.recovered=false;this.quarantined=null;
 }
 // Read assuming the caller holds the queue lock. Only a parse/shape
 // failure is corruption (quarantine, start empty); any other read error
 // is operational and fails closed, unquarantined.
 async #readLocked(){
  let raw;
  try{raw=await readFile(this.file,'utf8');}
  catch(e){if(e.code==='ENOENT')return [];throw operationalReadError(this.file,e);}
  let data;
  try{
   data=JSON.parse(raw);
   if(!Array.isArray(data.tasks))throw Error('Invalid queue');
   const tasks=data.tasks.map(t=>{
    if(!t||!STATES.has(t.status)||typeof t.id!=='string'||typeof t.kind!=='string')throw Error('Invalid task');
    return t;
   });
   // A queue file written before approval stripping (version 1, or no
   // version) may carry baked-in approval flags in task inputs: a task
   // already in the queue is never touched by schedule loading, and a
   // first or sole workflow step has no dependsOn to gate it. Strip the
   // flag when loading such a legacy file, so a previously stored
   // approval can never execute a privileged handler after an upgrade.
   // Files written by this version carry version 2: their tasks were
   // vetted at the enqueue and submit boundaries, so a fresh approval
   // granted at execution time survives the load. Approval is
   // per-execution, granted by a human at execution time -- it is never
   // a durable property of a legacy task.
   if(data.version!==QUEUE_VERSION){
    for(const t of tasks){
     if(t.input&&typeof t.input==='object')delete t.input.approved;
    }
   }
   return tasks;
  }catch(e){
   if(!isCorruptStateError(e))throw e;
   const dest=await quarantineCorruptFile(this.file,raw);
   if(dest){this.recovered=true;this.quarantined=basename(dest);}
   return [];
  }
 }
 // Read-only snapshot for polling (cancellation watch): never quarantines.
 // A corrupt or unreadable snapshot is retried on the next poll.
 async #readSnapshot(){
  try{
   const data=JSON.parse(await readFile(this.file,'utf8'));
   if(!Array.isArray(data.tasks))return [];
   return data.tasks.filter(t=>t&&STATES.has(t.status)&&typeof t.id==='string'&&typeof t.kind==='string');
  }catch{return [];}
 }
 #recover(tasks){
  const now=Date.now();
  return tasks.map(task=>{
   if(task.status!=='running')return task;
   // A running task is stale only when its liveness lease has gone quiet.
   // The lease (lastSeenAt) is refreshed while the worker executes; fall back
   // to startedAt for tasks written before the lease existed. A task with no
   // usable timestamp is treated as interrupted, as before.
   const lastSeen=Date.parse(task.lastSeenAt||task.startedAt);
   const staleMs=Number.isFinite(lastSeen)?now-lastSeen:Infinity;
   if(staleMs<=STALE_MS)return task;
   if(Number.isInteger(task.workerPid)&&task.workerPid>0){
    return isProcessAlive(task.workerPid)?task:this.#reclaim(task,now);
   }
   // Older records lack a worker PID. Preserve the longer grace period
   // before recovering them without a liveness signal.
   return staleMs>ABANDONED_MS?this.#reclaim(task,now):task;
  });
 }
 #reclaim(task,now){
  // An approved attempt whose worker crashed before recording an outcome
  // can never be re-run under the same approval: the approval was spent
  // when the claim became durable, and the operation may already have
  // taken effect. Record the interrupted outcome and require fresh
  // approval before another execution.
  if(task.approvalSpent){
   const out={...task,status:'failed',recovered:true,error:'Worker crashed before the outcome was recorded; outcome unknown — fresh approval required before another execution',finishedAt:new Date(now).toISOString()};
   delete out.approvalSpent;
   return out;
  }
  const error=task.cancelRequestedAt?'Worker stopped before confirming cancellation':
   task.attempts>=DEFAULT_MAX_ATTEMPTS?'Crash recovery attempt limit reached':null;
  if(error)return {...task,status:'failed',recovered:true,error,finishedAt:new Date(now).toISOString()};
  return {...task,status:'queued',recovered:true};
 }
 async load(){return this.#locked(async()=>this);}
 async #persist(){await mkdir(dirname(this.file),{recursive:true});const tmp=this.file+'.'+randomUUID()+'.tmp';await writeFile(tmp,JSON.stringify({version:QUEUE_VERSION,tasks:this.tasks},null,2),{mode:0o600});await rename(tmp,this.file);}
 async save(){await this.#persist();}
 async #locked(fn){
  await mkdir(dirname(this.file),{recursive:true});
  const lock=this.file+'.lock';let h;
  for(let attempt=0;attempt<100;attempt++){
   try{h=await open(lock,'wx',0o600);break;}
   catch(e){
    if(e.code!=='EEXIST')throw e;
    try{if(Date.now()-(await stat(lock)).mtimeMs>STALE_MS)await rm(lock,{force:true});}
    catch(e){if(e.code!=='ENOENT')throw e;}
    await delay(50);
   }
  }
  if(!h)throw Error('Queue lock unavailable');
  try{
   const stored=await this.#readLocked();
   this.tasks=this.#recover(stored);
   if(this.tasks.some((task,index)=>task!==stored[index]))await this.#persist();
   return await fn();
  }
  finally{await h.close();await rm(lock,{force:true});}
 }
 async enqueue(kind,input={}, {idempotencyKey}={}){
  if(idempotencyKey!==undefined&&(typeof idempotencyKey!=='string'||!idempotencyKey))throw TypeError('Invalid idempotency key');
  const [task]=await this.#enqueue([{kind,input}],false,idempotencyKey);
  return task;
 }
 async enqueueSequence(steps){
  return this.#enqueue(steps,true);
 }
 async #enqueue(steps,sequential,idempotencyKey){
  for(const {kind} of steps){
   if(typeof kind!=='string'||!Object.hasOwn(this.handlers,kind)||typeof this.handlers[kind]!=='function')throw TypeError('Unregistered task kind');
  }
  return this.#locked(async()=>{
   if(idempotencyKey!==undefined){
    const existing=this.tasks.find(task=>task.idempotencyKey===idempotencyKey);
    if(existing)return [structuredClone(existing)];
   }
   const tasks=[];
   for(const {kind,input} of steps){
    const task={id:randomUUID(),kind,input:structuredClone(input),status:'queued',createdAt:new Date().toISOString(),attempts:0};
    if(idempotencyKey!==undefined)task.idempotencyKey=idempotencyKey;
    if(sequential&&tasks.length)task.dependsOn=tasks.at(-1).id;
    tasks.push(task);
   }
   this.tasks.push(...tasks);
   await this.#persist();
   return structuredClone(tasks);
  });
 }
 list(){return structuredClone(this.tasks);}
 /** Cancel queued work or record a request for a running, cancellable handler. */
 async cancel(id){
  if(typeof id!=='string'||!id)throw new TypeError('Task id required');
  return this.#locked(async()=>{
   const t=this.tasks.find(x=>x.id===id);
   if(!t)return null;
   if(t.status==='running'){
    if(t.cancellable!==true)throw new Error('Cannot cancel a running task of this kind');
    if(t.cancelRequestedAt)return structuredClone(t);
    t.cancelRequestedAt=new Date().toISOString();
   }else if(t.status==='queued'){
    t.status='cancelled';
    t.finishedAt=new Date().toISOString();
   }else return structuredClone(t);
   await this.#persist();return structuredClone(t);
  });
 }
 /** Explicit retry of a failed task; no unbounded automatic retries. */
 async retry(id,{maxAttempts=DEFAULT_MAX_ATTEMPTS}={}){
  if(typeof id!=='string'||!id)throw new TypeError('Task id required');
  if(!Number.isInteger(maxAttempts)||maxAttempts<1||maxAttempts>10)throw new RangeError('Invalid retry limit');
  return this.#locked(async()=>{
   const t=this.tasks.find(x=>x.id===id);
   if(!t)return null;
   if(t.status!=='failed')throw new Error('Only failed tasks can be retried');
   if(t.attempts>=maxAttempts)throw new Error('Retry limit reached');
   t.status='queued';delete t.error;delete t.finishedAt;delete t.cancelRequestedAt;
   await this.#persist();return structuredClone(t);
  });
 }

 async refresh(){return this.load();}
 async runNext(){return this.#run();}
 async runById(id){
  if(typeof id!=='string')return null;
  return this.#run(id);
 }
 async #run(id){
  const task=await this.#locked(async()=>{
   // Resolve descendants of explicitly cancelled prerequisites. Failed jobs
   // remain retryable, so their dependents must remain queued and blocked.
   // Propagate cancellations through longer workflow chains in one transaction.
   const byId=new Map(this.tasks.map(t=>[t.id,t]));
   let changed=false;
   for(let pass=0;pass<this.tasks.length;pass++){
    let advanced=false;
    for(const blocked of this.tasks){
     if(blocked.status!=='queued'||!blocked.dependsOn)continue;
     const parent=byId.get(blocked.dependsOn);
     if(parent&&parent.status==='cancelled'){
      blocked.status='cancelled';
      blocked.error=`Dependency ${parent.id} ended as ${parent.status}`;
      blocked.finishedAt=new Date().toISOString();
      advanced=true;changed=true;
     }
    }
    if(!advanced)break;
   }
   if(changed)await this.#persist();
   const completed=new Set(this.tasks.filter(t=>t.status==='completed').map(t=>t.id));
   const t=this.tasks.find(x=>(id===undefined||x.id===id)&&x.status==='queued'&&
    (x.dependsOn===undefined||completed.has(x.dependsOn)));
   if(!t)return null;
   // Consume the approval when claiming the task, in the same locked
   // write that marks it running: the approval is passed to this attempt
   // only and is spent once the claim is durable. If the worker crashes
   // before recording an outcome, recovery records the interrupted
   // outcome and requires fresh approval before another execution --
   // the operation may already have taken effect, so it is never
   // re-run under the spent approval. Approval is per-execution,
   // granted by a human at execution time -- it is never a durable
   // property of the task.
   const approved=t.input&&typeof t.input==='object'?t.input.approved:undefined;
   if(t.input&&typeof t.input==='object')delete t.input.approved;
   if(approved===true)t.approvalSpent=true;
   t.status='running';t.startedAt=new Date().toISOString();t.lastSeenAt=t.startedAt;t.workerPid=process.pid;t.attempts=(t.attempts||0)+1;
   t.cancellable=this.handlers[t.kind]?.cancellable===true;
   await this.#persist();
   const claimed=structuredClone(t);
   if(approved!==undefined&&claimed.input&&typeof claimed.input==='object')claimed.input.approved=approved;
   return claimed;
  });
  if(!task)return null;
  const cancellation=new AbortController();
  const stopPolling=new AbortController();
  const monitor=task.cancellable?this.#watchCancellation(task,cancellation,stopPolling.signal):null;
  const leaseStop=new AbortController();
  const lease=this.#refreshLease(task,leaseStop);
  let result,error,cancelled=false;
  try{
   const fn=this.handlers[task.kind];
   if(typeof fn!=='function')throw Error('Handler unavailable');
   result=await fn(structuredClone(task.input),{signal:cancellation.signal});
  }catch(e){
   cancelled=cancellation.signal.aborted&&e===cancellation.signal.reason;
   if(!cancelled)error=String(e?.message||e);
  }finally{
   stopPolling.abort();
   leaseStop.abort();
   await monitor;
   await lease;
  }
  return this.#locked(async()=>{
   const t=this.tasks.find(x=>x.id===task.id);
   if(!t)throw Error('Task disappeared');
   // A stale lease may have been recovered/reclaimed by another worker.
   if(t.status!=='running'||t.attempts!==task.attempts)return structuredClone(t);
   // The outcome is the handler's actual outcome, not the cancellation
   // request. A handler that finished normally completed its operation,
   // so its result is retained; a handler that errored failed; only a
   // handler that confirmed the abort is cancelled. Recording a task as
   // cancelled while its operation actually completed would hide a
   // completed side effect, just as recording it as completed while a
   // cancellation was requested would hide the request. The request
   // itself is preserved as cancelRequestedAt on the record in all
   // three cases. A recorded cancellation is not proof the operation
   // actually stopped, and discarding a result does not reverse side
   // effects.
   if(cancelled){
    t.status='cancelled';delete t.result;
    if(error!==undefined)t.error=error;
    else delete t.error;
   }
   else if(error!==undefined){t.error=error;t.status='failed';}
   else{t.result=result;t.status='completed';delete t.error;}
   // The attempt's outcome is recorded, so the spent-approval flag is
   // no longer needed. A later retry finds no approval.
   delete t.approvalSpent;
   t.finishedAt=new Date().toISOString();
   await this.#persist();return structuredClone(t);
  });
 }
 async #watchCancellation(task,controller,stop){
  while(!stop.aborted){
   try{
    await delay(CANCELLATION_POLL_MS,undefined,{signal:stop});
    const tasks=await this.#readSnapshot();
    const current=tasks.find(item=>item.id===task.id);
    if(!stop.aborted&&current?.status==='running'&&current.attempts===task.attempts&&current.cancelRequestedAt){
     controller.abort();
     return;
    }
   }catch{
    // An unavailable snapshot can be retried on the next poll.
   }
  }
 }
 /** Keep the claimed task's liveness lease fresh while its handler runs. */
 async #refreshLease(task,stop){
  while(!stop.signal.aborted){
   try{
    await delay(this.leaseRefreshMs,undefined,{signal:stop.signal});
   }catch{
    return;
   }
   if(stop.signal.aborted)return;
   try{
    await this.#locked(async()=>{
     const t=this.tasks.find(x=>x.id===task.id);
     // The lease is lost when another worker recovered or reclaimed the task.
     if(!t||t.status!=='running'||t.attempts!==task.attempts){stop.abort();return;}
     t.lastSeenAt=new Date().toISOString();
     await this.#persist();
    });
   }catch{
    // A transient lock or snapshot error leaves the lease to the next refresh.
   }
  }
 }
}
