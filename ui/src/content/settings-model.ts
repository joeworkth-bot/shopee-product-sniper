import type {ReactNode} from 'react';
export const settingsCategories=[{id:'overview',label:'ภาพรวมการตั้งค่า'},{id:'runtime',label:'ระบบบนเครื่อง'},{id:'notifications',label:'การแจ้งเตือน'},{id:'backup',label:'สำรองและกู้คืน'},{id:'appearance',label:'การแสดงผล'}] as const;
export type SettingsCategory=typeof settingsCategories[number]['id'];
export type SettingsExtras=Partial<Record<'runtime'|'general'|'score'|'connections'|'backup'|'appearance',ReactNode>>;
export function settingsCategory(hash:string):SettingsCategory{const id=hash.split('/')[1];return settingsCategories.some(c=>c.id===id)?id as SettingsCategory:'overview';}
export type HelpTopic='intro'|'android'|'meta'|'requests'|'general'|'score'|'connections'|SettingsCategory;
export interface QuarantineView {hash:string;quarantine:{requests:Array<{requestId:string;jobId:string;stage:string;createdAt:string}>}|null}
