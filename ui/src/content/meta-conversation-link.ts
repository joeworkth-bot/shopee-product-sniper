/** Use the current request binding; an older job/conversation may belong to a prior attempt. */
export function currentMetaConversation(operationId:string|undefined,requests:ReadonlyArray<{id:string;checkpoint?:{conversationUrl?:unknown}|null}>):string|null {
 if(!operationId)return null;
 const value=requests.find(request=>request.id===operationId)?.checkpoint?.conversationUrl;
 return typeof value==='string'&&/^https:\/\/(www\.)?meta\.ai\/prompt\/[A-Za-z0-9_-]+$/.test(value)?value:null;
}
