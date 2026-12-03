import test from 'node:test';
import assert from 'node:assert/strict';
import {createApiServer} from '../src/api/server.js';
import {contentFixture} from './content-fixtures.js';

const templates={ref:'ภาพ {{product_name}} ช่อง {{channel_name}}',video:'วิดีโอ {{duration_seconds}} {{channel_style}}',caption:'แคปชัน {{product_url}} {{product_analysis}}'};
function server(){const f=contentFixture();f.contentDb.close();const token='template-test-token-'.repeat(3);const api=createApiServer({db:f.db,repos:f.repos,token,allowedOrigins:[],contentRoot:f.root,commands:{scan:()=>'',pause:()=>'',resume:()=>''}});return {f,api,headers:{authorization:'Bearer '+token}};}
test('template settings are versioned and stale saves cannot overwrite current instructions',async()=>{
 const {f,api,headers}=server();try{
 const url='/api/v1/content/prompt-templates';assert.equal((await api.inject({method:'PATCH',url,payload:{expectedRevision:1,templates}})).statusCode,401);
 const saved=await api.inject({method:'PATCH',url,headers,payload:{expectedRevision:1,templates}});assert.equal(saved.statusCode,200,saved.body);assert.equal(saved.json().revision,2);
 assert.equal((await api.inject({method:'PATCH',url,headers,payload:{expectedRevision:1,templates}})).statusCode,409);
 const status=(await api.inject({url:'/api/v1/content/status',headers})).json();assert.deepEqual(status.settings.promptTemplates.templates,templates);assert.deepEqual(status.requests,[]);
 }finally{await api.close();f.close();}
});
test('local preview renders each part once and rejects unknown variables without a Meta request',async()=>{
 const {f,api,headers}=server();try{
 const payload={channelId:'channel-01',productName:'รองเท้า {{channel_name}}',productUrl:'https://shopee.co.th/product/1/1',templates};
 const preview=await api.inject({method:'POST',url:'/api/v1/content/prompt-preview',headers,payload});assert.equal(preview.statusCode,200,preview.body);assert.equal(preview.json().rendered.ref,'ภาพ รองเท้า {{channel_name}} ช่อง ช่อง 1');
 const invalid=await api.inject({method:'PATCH',url:'/api/v1/content/prompt-templates',headers,payload:{expectedRevision:1,templates:{...templates,ref:'{{credential}}'}}});assert.equal(invalid.statusCode,400);
 const status=(await api.inject({url:'/api/v1/content/status',headers})).json();assert.deepEqual(status.requests,[]);assert.equal(status.settings.promptTemplates.revision,1);
 }finally{await api.close();f.close();}
});
test('per-channel override is explicit, blank instructions fail and default parts are inherited',async()=>{
 const {f,api,headers}=server();try{
 const status=(await api.inject({url:'/api/v1/content/status',headers})).json();const {id,revision,updatedAt,...config}=status.channels[0];
 const saved=await api.inject({method:'PATCH',url:'/api/v1/content/channels/'+id,headers,payload:{revision,config:{...config,promptOverrides:{ref:'เฉพาะ {{channel_name}}'}}}});assert.equal(saved.statusCode,200,saved.body);
 const preview=await api.inject({method:'POST',url:'/api/v1/content/prompt-preview',headers,payload:{channelId:id,productName:'รองเท้า',productUrl:'https://shopee.co.th/product/1/1'}});assert.equal(preview.statusCode,200);assert.equal(preview.json().rendered.ref,'เฉพาะ ช่อง 1');assert.ok(preview.json().rendered.video.length>0);
 assert.equal((await api.inject({method:'PATCH',url:'/api/v1/content/channels/'+id,headers,payload:{revision:revision+1,config:{...config,promptOverrides:{ref:' '}}}})).statusCode,400);
 }finally{await api.close();f.close();}
});
