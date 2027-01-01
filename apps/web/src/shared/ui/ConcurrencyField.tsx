import React, {createContext, useContext, useState} from "react";
import {ConcurrencySchema, DEFAULT_CONCURRENCY, MAX_CONCURRENCY} from "@llmcheck/spec";
import {useI18n} from "../i18n/index.tsx";

const KEY = "llmcheck_concurrency";
interface Preference {
  override?: number;
  setOverride: (value?: number) => void;
  capacity: number;
}

const ConcurrencyContext = createContext<Preference>({
  capacity:MAX_CONCURRENCY, setOverride:()=>{}
});

function readPreference(){
  try{
    const raw = localStorage.getItem(KEY);
    return ConcurrencySchema.safeParse(Number(raw)).data;
  }catch{
    return undefined;
  }
}

export function ConcurrencyProvider({capacity = MAX_CONCURRENCY,children}:{capacity?:number;children:React.ReactNode}){
  const [override, setValue] = useState(readPreference);
  function setOverride(value?:number){
    setValue(value);
    try {
      if(value===undefined) localStorage.removeItem(KEY);
      else localStorage.setItem(KEY,String(value));
    }catch{
      // Storage is optional. The current workspace still shares the selection.
    }
  }
  return <ConcurrencyContext.Provider value={{override,setOverride,capacity}}>{children}</ConcurrencyContext.Provider>;
}

export function ConcurrencySelect({value,onChange,disabled,automatic, max=MAX_CONCURRENCY}:{
  value?:number;
  onChange:(value:number|undefined)=>void;
  disabled?:boolean;
  automatic?:string;
  max?:number;
}){
  return <select value={value??""} disabled={disabled} onChange={(e)=>onChange(e.target.value ? Number(e.target.value):undefined)}>
    {automatic && <option value="">{automatic}</option>}
    {Array.from({length:max},(_,i)=><option key={i+1} value={i+1}>{i+1}</option>)}
  </select>;
}

/** Operation batches take one server slot per model. Cases share a single run. */
export function useConcurrency({scope,disabled=false,defaultValue}:{
  scope:"operations"|"cases"; disabled?:boolean; defaultValue?:number;
}) {
  const {t}=useI18n();
  const {override: preference,setOverride,capacity}=useContext(ConcurrencyContext);
  // Another tab in this workspace can change its selection during an active batch.
  const [override, setOverrideSnapshot] = useState(preference);
  if (!disabled && override !== preference) setOverrideSnapshot(preference);
  const fallback=defaultValue ?? DEFAULT_CONCURRENCY;
  const requested=override ?? fallback;
  const concurrency=scope==="operations"? Math.min(requested,capacity):requested;
  const automatic=defaultValue!==undefined
    ? t(`跟随方案（${fallback}）`,`Playbook (${fallback})`)
    : t(`默认（${fallback}）`,`Default (${fallback})`);
  const field=<div className="concurrency-field">
    <label>
      <span>{t("并发数","Concurrency")}</span>
      <ConcurrencySelect value={override} automatic={automatic} onChange={setOverride} disabled={disabled}/>
    </label>
    <span className="muted text-xs">
    {concurrency < requested
      ? t(`受服务端容量限制，本次最多并行 ${concurrency} 项。`,`Server capacity limits this batch to ${concurrency} at once.`)
      : t("各页面共用，仅对新任务生效。","Shared across pages. Applies to new tasks.")}
    </span>
  </div>;
  return {concurrency,field,override};
}
