import type Database from 'better-sqlite3';

export const JOB_INDEX_SLOT='{job_index_from_system}';

/** Lifetime ledger: deliberately independent of jobs/workspace deletion. */
export function initializeJobIndexes(db:Database.Database):void {
 db.exec(`CREATE TABLE IF NOT EXISTS content_job_index_sequence (
  index_value INTEGER PRIMARY KEY AUTOINCREMENT,root_job_id TEXT NOT NULL UNIQUE);
 CREATE TABLE IF NOT EXISTS content_job_indexes (
  job_id TEXT PRIMARY KEY,index_value INTEGER NOT NULL REFERENCES content_job_index_sequence(index_value));`);
}
export function jobIndex(db:Database.Database,id:string):number|undefined {
 return (db.prepare('SELECT index_value FROM content_job_indexes WHERE job_id=?').get(id) as {index_value:number}|undefined)?.index_value;
}
/** Allocate with the caller's admission transaction; retries share the root's slot. */
export function assignJobIndex(db:Database.Database,id:string,sourceId?:string):number {
 return db.transaction(()=>{
  const visited=new Set<string>();
  const allocate=(jobId:string,parent?:string):number=>{
   if(visited.has(jobId))throw Error('JOB_INDEX retry lineage cycle');visited.add(jobId);
   const existing=jobIndex(db,jobId);
   if(existing!==undefined&&!parent)return existing;
   let source=parent;
   if(!source){const retry=db.prepare('SELECT json FROM meta_cache WHERE key=?').get('production-retry:'+jobId) as {json:string}|undefined;if(retry)source=(JSON.parse(retry.json) as {originalJobId:string}).originalJobId;}
   let index:number;
   if(source){
    if(!db.prepare('SELECT 1 FROM jobs WHERE id=?').get(source))throw Error('JOB_INDEX original job missing');
    index=allocate(source);
   }else{
    db.prepare('INSERT INTO content_job_index_sequence(root_job_id) VALUES(?) ON CONFLICT(root_job_id) DO NOTHING').run(jobId);
    index=(db.prepare('SELECT index_value FROM content_job_index_sequence WHERE root_job_id=?').get(jobId) as {index_value:number}).index_value;
   }
   if(!Number.isSafeInteger(index)||index<1)throw Error('JOB_INDEX exhausted');
   if(existing!==undefined&&existing!==index)throw Error('JOB_INDEX cannot change');
   db.prepare('INSERT INTO content_job_indexes(job_id,index_value) VALUES(?,?) ON CONFLICT(job_id) DO NOTHING').run(jobId,index);
   return index;
  };
  return allocate(id,sourceId);
 }).immediate();
}
