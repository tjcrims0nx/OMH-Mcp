/** Reviewable skill improvement proposals; never install automatically. */
import {readFile,writeFile,rename,mkdir} from 'node:fs/promises';
import {dirname,basename} from 'node:path';
import {randomUUID} from 'node:crypto';
import {publishSkill} from './skill-studio.mjs';
import {withStateLock} from './state-lock.mjs';
import {quarantineCorruptFile,isCorruptStateError,operationalReadError} from './state-recovery.mjs';
export class SkillProposalStore {
 constructor(file){if(!file)throw TypeError('File required');this.file=file;this.proposals=[];this.recovered=false;this.quarantined=null;}
 async #loadLocked(){
  let raw;
  try{raw=await readFile(this.file,'utf8');}
  catch(e){if(e.code==='ENOENT'){this.proposals=[];return this;}throw operationalReadError(this.file,e);}
  let x;
  try{x=JSON.parse(raw);if(!Array.isArray(x.proposals))throw Error('Invalid proposal file');}
  catch(e){
   if(!isCorruptStateError(e))throw e;
   const dest=await quarantineCorruptFile(this.file,raw);
   if(dest){this.recovered=true;this.quarantined=basename(dest);}
   this.proposals=[];
   return this;
  }
  this.proposals=x.proposals;
  return this;
 }
 async load(){return withStateLock(this.file,async()=>this.#loadLocked());}
 async save(){await mkdir(dirname(this.file),{recursive:true});const tmp=this.file+'.'+randomUUID()+'.tmp';await writeFile(tmp,JSON.stringify({version:1,proposals:this.proposals},null,2),{mode:0o600});await rename(tmp,this.file);}
 async #transaction(change){return withStateLock(this.file,async()=>{await this.#loadLocked();const result=await change();await this.save();return result;});}
 async propose({name,description,instructions,evidence=''}={}){if(typeof name!=='string'||!/^[a-z][a-z0-9-]{1,48}$/.test(name)||typeof description!=='string'||description.length>500||!description.trim()||typeof instructions!=='string'||instructions.length>50000||!instructions.trim()||typeof evidence!=='string'||evidence.length>4000)throw TypeError('Invalid skill proposal');const p={id:randomUUID(),name,description,instructions,evidence,status:'pending',createdAt:new Date().toISOString()};return this.#transaction(async()=>{this.proposals.push(p);return structuredClone(p);});}
 list(status){return structuredClone(this.proposals.filter(p=>!status||p.status===status));}
 async review(id,{decision,approved=false,root}={}){if(approved!==true)throw Error('Human review approval required');if(!['accept','reject'].includes(decision))throw TypeError('Invalid review decision');return this.#transaction(async()=>{const p=this.proposals.find(x=>x.id===id&&x.status==='pending');if(!p)throw Error('Proposal missing or reviewed');if(decision==='accept'){const r=await publishSkill({root,name:p.name,description:p.description,instructions:p.instructions,approved:true});p.path=r.path;p.status='accepted';}else p.status='rejected';p.reviewedAt=new Date().toISOString();return structuredClone(p);});}
}
