/** Explicitly approved, project-scoped durable memory. No implicit collection. */
import {readFile,writeFile,rename,mkdir} from 'node:fs/promises';
import {dirname,basename} from 'node:path';
import {randomUUID} from 'node:crypto';
import {withStateLock} from './state-lock.mjs';
import {quarantineCorruptFile,isCorruptStateError,operationalReadError} from './state-recovery.mjs';
export class MemoryStore {
  constructor(file,{maxEntries=1000}={}) {if(!file||!Number.isInteger(maxEntries)||maxEntries<1)throw new TypeError('Invalid memory configuration');this.file=file;this.maxEntries=maxEntries;this.entries=[];this.recovered=false;this.quarantined=null;}
  // Load assuming the caller holds the store's transaction lock.
  // Only a parse/shape failure is corruption (quarantine, start empty);
  // any other read error is operational and fails closed, unquarantined.
  async #loadLocked(){
   let raw;
   try{raw=await readFile(this.file,'utf8');}
   catch(e){if(e.code==='ENOENT'){this.entries=[];return this;}throw operationalReadError(this.file,e);}
   let obj;
   try{obj=JSON.parse(raw);if(obj.version!==1||!Array.isArray(obj.entries))throw Error('Invalid memory file');}
   catch(e){
    if(!isCorruptStateError(e))throw e;
    const dest=await quarantineCorruptFile(this.file,raw);
    if(dest){this.recovered=true;this.quarantined=basename(dest);}
    this.entries=[];
    return this;
   }
   this.entries=obj.entries;
   return this;
  }
  async load(){return withStateLock(this.file,async()=>this.#loadLocked());}
  async save(){await mkdir(dirname(this.file),{recursive:true});const tmp=`${this.file}.${randomUUID()}.tmp`;await writeFile(tmp,JSON.stringify({version:1,entries:this.entries},null,2),{mode:0o600});await rename(tmp,this.file);}
  async #transaction(change){return withStateLock(this.file,async()=>{await this.#loadLocked();const result=await change();await this.save();return result;});}
  list({scope}={}){return structuredClone(this.entries.filter(e=>!scope||e.scope===scope));}
  search(query,{scope,limit=20}={}){if(typeof query!=='string'||!Number.isInteger(limit)||limit<1)throw new TypeError('Invalid query');const q=query.toLowerCase().trim();return this.list({scope}).filter(e=>`${e.title} ${e.content}`.toLowerCase().includes(q)).slice(0,limit);}
  async add({scope='global',title,content,approved=false}={}){if(approved!==true)throw Error('Explicit approval required to store memory');if(![scope,title,content].every(v=>typeof v==='string'&&v.trim()))throw new TypeError('Invalid entry');if(scope.length>120||title.length>200||content.length>20000)throw new RangeError('Entry too large');const entry={id:randomUUID(),scope,title,content,createdAt:new Date().toISOString()};return this.#transaction(async()=>{this.entries.push(entry);if(this.entries.length>this.maxEntries)this.entries.splice(0,this.entries.length-this.maxEntries);return structuredClone(entry);});}
  async remove(id){return this.#transaction(async()=>{const n=this.entries.length;this.entries=this.entries.filter(e=>e.id!==id);return n!==this.entries.length;});}
}
