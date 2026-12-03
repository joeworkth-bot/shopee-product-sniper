/** NFC + collapsed whitespace; count Unicode code points, not UTF-16 or graphemes. */
export const normalizeCopy = (text: string): string => text.normalize('NFC').replace(/\s+/gu, ' ').trim();
export const characterCount = (text: string): number => Array.from(normalizeCopy(text)).length;
/** Editorial choice for new drafts; not a platform limit or ranking guarantee. */
export const SHOPEE_VIDEO_COPY_POLICY='shopee-video-v1' as const;
export const metaHashtags=(categoryTags:readonly string[]):string[]=>[...new Set(['#ShopeeVideo',...categoryTags])];
export function validateMetaSocial(caption:string,hashtags:readonly string[]):void {
  const tags=hashtags.map(normalizeCopy),count=characterCount(socialText(caption,tags));
  if(tags.length<3||tags.length>4||new Set(tags.map(t=>t.toLocaleLowerCase('en'))).size!==tags.length)throw new Error('social: require3-4distinct relevant hashtags');
  if(count<140||count>150)throw new Error(`social: caption with spaces/hashtags must be140-150characters (${count}); rewrite without dropping tags`);
}
export function socialText(caption: string, hashtags: readonly string[]): string {
  return normalizeCopy([caption, ...hashtags].join(' '));
}
export function fitSocial(caption: string, hashtags: readonly string[]): {caption:string;hashtags:string[];text:string;characters:number} {
  caption=normalizeCopy(caption);
  const tags=[...new Set(hashtags.map(normalizeCopy))];
  if(tags.some(t=>!/^#[\p{L}\p{M}\p{N}_]+$/u.test(t)))throw new Error('social: invalid hashtag');
  while(tags.length && characterCount(socialText(caption,tags))>150)tags.pop();
  const text=socialText(caption,tags),characters=characterCount(text);
  if(characters>150)throw new Error('social: caption exceeds 150 characters; rewrite a complete caption');
  return {caption,hashtags:tags,text,characters};
}
