import type {ButtonHTMLAttributes} from 'react';
export function ThemeSwitch({checked,label,...props}:{checked:boolean|undefined;label:string}&Omit<ButtonHTMLAttributes<HTMLButtonElement>,'role'|'aria-checked'>){
 if(checked===undefined)return <span className="theme-switch-loading" role="status" aria-label={label+' · กำลังอ่านสถานะ'}>—</span>;
 return <button type="button" className="theme-switch" role="switch" aria-label={label} aria-checked={checked} {...props}><span aria-hidden="true"/></button>;
}
