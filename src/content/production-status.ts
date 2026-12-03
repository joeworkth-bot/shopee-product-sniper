/** Public read status only; execution continues to use the immutable JobState. */
export const productionStatusLabels={QUEUED:'รอคิว',PRODUCING:'กำลังผลิต',WAITING_META:'รอผล Meta',CHECKING:'กำลังตรวจและเตรียมคลิป',SENT_TO_LIBRARY:'ผลิตผ่านเข้าคลังแล้ว',FAILED:'ผลิตล้มเหลว',ATTENTION:'ตรวจข้อมูลหรือเงื่อนไข',CANCELLED:'ยกเลิก'} as const;
export type ProductionPublicStatus=keyof typeof productionStatusLabels;
export interface ProductionStatusContext {activeClaim?:boolean;released?:boolean;retryPending?:boolean;failureFinal?:boolean;resultCheckPending?:boolean;releasePending?:boolean;held?:boolean}
/** A deferred error reason is not a manual incident while original-result recovery remains automatic. */
export function originalResultCheckPendingSql(alias='j'):string {
 if(!/^[A-Za-z_][A-Za-z0-9_]*$/.test(alias))throw Error('Invalid job alias');
 return `EXISTS(SELECT 1 FROM meta_requests result_request WHERE result_request.id=json_extract(${alias}.json,'$.operationId') AND result_request.job_id=${alias}.id
 AND json_extract(result_request.json,'$.id')=result_request.id AND json_extract(result_request.json,'$.jobId')=${alias}.id
 AND json_extract(result_request.json,'$.stage')=json_extract(${alias}.json,'$.stage') AND result_request.status IN ('SUBMITTING','SUBMITTED','WAITING')
 AND json_extract(result_request.json,'$.recovery.scope')='job' AND (coalesce(json_extract(result_request.json,'$.recovery.exhausted'),0)=0 OR coalesce(json_extract(result_request.json,'$.recovery.manual'),0)=1 OR (json_extract(result_request.json,'$.recovery.originalRead.state') IN ('scheduled','checking') AND json_extract(result_request.json,'$.recovery.originalRead.attempts')<4)))`;
}
/** Bounded committed-release evidence shared by production and overview reads. */
export function releasedProductionJobSql(alias='j'):string {
 if(!/^[A-Za-z_][A-Za-z0-9_]*$/.test(alias))throw Error('Invalid job alias');
 const proof=alias+'_release_proof',job=alias+'_release_job',pkg=alias+'_release_package',asset=alias+'_release_asset';
 // Typed scalars can use the compact covering index; JSON arrays would rehydrate the frozen plan.
 return `EXISTS(WITH ${proof} AS MATERIALIZED (
 SELECT json_extract(${job}.json,'$.videoAssetId') video_id,json_extract(${job}.json,'$.technical.technicalPass') technical_pass,json_extract(${job}.json,'$.technical.sha256') technical_sha,${pkg}.json package_json
 FROM packages ${pkg} CROSS JOIN jobs ${job} ON ${job}.id=${alias}.id
 WHERE ${pkg}.job_id=${alias}.id AND json_extract(${pkg}.json,'$.jobId')=${alias}.id
 AND json_extract(${pkg}.json,'$.revision')=${alias}.revision AND json_extract(${pkg}.json,'$.channelId')=${alias}.channel_id
 AND json_extract(${pkg}.json,'$.product.shopId')||':'||json_extract(${pkg}.json,'$.product.itemId')=${alias}.product_id
 AND json_extract(${pkg}.json,'$.release.kind') IN ('human','automatic') AND json_extract(${pkg}.json,'$.status') IN ('READY','SUPERSEDED'))
 SELECT 1 FROM ${proof} JOIN assets ${asset} ON ${asset}.id=${proof}.video_id
 WHERE ${proof}.technical_pass=1 AND json_extract(${asset}.json,'$.role')='video'
 AND json_extract(${asset}.json,'$.mime')='video/mp4' AND json_extract(${asset}.json,'$.jobId')=${alias}.id
 AND json_extract(${asset}.json,'$.sha256')=${proof}.technical_sha
 AND json_extract(${proof}.package_json,'$.video.sha256')=json_extract(${asset}.json,'$.sha256'))`;
}
export function productionPublicStatus(job:{state:string;error?:string|null},context:ProductionStatusContext={}):ProductionPublicStatus {
 if(job.state==='CANCELLED')return context.released&&!context.failureFinal&&!context.retryPending&&!context.releasePending?'SENT_TO_LIBRARY':'CANCELLED';
 if(job.state==='FAILED')return context.released&&!context.failureFinal&&!context.retryPending&&!context.releasePending?'SENT_TO_LIBRARY':'FAILED';
 if(context.failureFinal)return 'FAILED';
 if(context.held)return 'ATTENTION';
 if(['DEFERRED','WAITING'].includes(job.state)&&context.resultCheckPending)return 'WAITING_META';
 if((context.retryPending||context.releasePending)&&['NEEDS_REVIEW','APPROVED'].includes(job.state))return 'CHECKING';
 if(context.retryPending&&['NEEDS_FIX','BLOCKED','PREPARING','QUEUED'].includes(job.state))return context.activeClaim?'PRODUCING':'QUEUED';
 if(['NEEDS_FIX','BLOCKED'].includes(job.state)||['DEFERRED','WAITING'].includes(job.state)&&!!job.error)return 'ATTENTION';
 if(job.state==='APPROVED')return context.released?'SENT_TO_LIBRARY':'CHECKING';
 if(['DOWNLOADED','NEEDS_REVIEW'].includes(job.state))return 'CHECKING';
 if(['SUBMITTED','WAITING','DEFERRED'].includes(job.state))return 'WAITING_META';
 if(job.state==='SUBMITTING'||job.state==='PREPARING'&&context.activeClaim)return 'PRODUCING';
 return 'QUEUED';
}
export function productionStatusFilterMatches(status:ProductionPublicStatus,requested:string,rawState?:string):boolean {
 const value=requested.toUpperCase();
 if(!value||value==='ALL')return true;
 if(value==='ACTIVE')return ['PRODUCING','WAITING_META','CHECKING'].includes(status);
 if(value==='COMPLETED')return status==='SENT_TO_LIBRARY';
 // The generic needs-action card includes final failures; public statuses stay distinct.
 if(value==='ACTION_REQUIRED')return status==='ATTENTION'||status==='FAILED';
 if(value in productionStatusLabels)return status===value;
 return rawState===value;
}
