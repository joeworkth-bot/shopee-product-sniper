export const WORK_DELAY_PRESETS={continuous:{label:'ทำต่อเนื่อง',minDelaySeconds:0,maxDelaySeconds:0},'1-5':{label:'1–5 นาที',minDelaySeconds:60,maxDelaySeconds:300},'5-10':{label:'5–10 นาที',minDelaySeconds:300,maxDelaySeconds:600},'10-15':{label:'10–15 นาที',minDelaySeconds:600,maxDelaySeconds:900}} as const;
export type WorkDelayPreset=keyof typeof WORK_DELAY_PRESETS;
