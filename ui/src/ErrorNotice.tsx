import {presentError} from './error-presentation';
/** Inline-safe presentation for errors inside tables, paragraphs and small labels. */
export function ErrorNotice({message}:{message:string|null|undefined}){
 if(!message)return null;const value=presentError(message);
 return <span className="error-notice"><span>{value.message}</span>{value.next&&<span> · {value.next}</span>}{value.detail&&<span> · รายละเอียดทางเทคนิค: <code>{value.detail}</code></span>}</span>;
}
