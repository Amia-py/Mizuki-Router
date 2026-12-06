'use strict';
// Qoder adapter: mint fresh cosy-key via WASM + sign request via WASM, using live dt-token.
// Exposes request(body, model) -> {status, headers, body} via native fetch.
const fs=require('fs'),path=require('path');
const DIR=__dirname;
const WASM=fs.readFileSync(path.join(DIR,'..','..','Mizuki-Lab','qoder_auth_0520.wasm'));
const enc=new TextEncoder();
let MEM,EXPORTS=null;

function buildImports(){
  const heap=new Array(1024).fill(undefined);heap.push(undefined,null,true,false);let next=heap.length;
  const obj=i=>heap[i],toObj=v=>{heap[next]=v;return next++};
  const crypto=require('crypto');
  const str=(p,l)=>{const b=EXPORTS?EXPORTS.memory.buffer:MEM.buffer;return new TextDecoder().decode(new Uint8Array(b).subarray(p>>>0,(p>>>0)+(l>>>0)))};
  const I={
    __wbg_Error_2e59b1b37a9a34c3:(m)=>toObj(new Error(String(obj(m)))),
    __wbg___wbindgen_is_function_49868bde5eb1e745:(x)=>typeof obj(x)==='function',
    __wbg___wbindgen_is_object_40c5a80572e8f9d3:(x)=>{const v=obj(x);return v!==null&&typeof v==='object'},
    __wbg___wbindgen_is_string_b29b5c5a8065ba1a:(x)=>typeof obj(x)==='string',
    __wbg___wbindgen_is_undefined_c0cca72b82b86f4d:(x)=>obj(x)===undefined,
    __wbg___wbindgen_throw_81fc77679af83bc6:(x)=>{throw obj(x)},
    __wbg_call_d578befcc3145dee:(f,t,a)=>toObj(obj(f).call(obj(t),obj(a))),
    __wbg_crypto_38df2bab126b63dc:()=>toObj(crypto.webcrypto),
    __wbg_getRandomValues_c44a50d8cfdaebeb:(c,a)=>{crypto.webcrypto.getRandomValues(obj(a));return 0},
    __wbg_getRandomValues_d49329ff89a07af1:(p,l)=>{crypto.randomFillSync(new Uint8Array((EXPORTS?EXPORTS.memory:MEM).buffer,p>>>0,l>>>0));return 0},
    __wbg_length_0c32cb8543c8e4c8:(x)=>obj(x).length>>>0,
    __wbg_msCrypto_bd5a034af96bcba6:()=>toObj(crypto.webcrypto),
    __wbg_new_99cabae501c0a8a0:()=>toObj(new Map()),
    __wbg_new_with_length_9cedd08484b73942:(n)=>toObj(new Uint8Array(n>>>0)),
    __wbg_node_84ea875411254db1:()=>toObj(crypto),
    __wbg_now_88621c9c9a4f3ffc:()=>Date.now(),
    __wbg_process_44c7a14e11e9f69e:()=>toObj(process),
    __wbg_prototypesetcall_3e05eb9545565046:(p,l,t)=>{Uint8Array.prototype.set.call(new Uint8Array((EXPORTS?EXPORTS.memory:MEM).buffer,p>>>0,l>>>0),obj(t));return 0},
    __wbg_randomFillSync_6c25eac9869eb53c:(c,p,l)=>{obj(c).randomFillSync(new Uint8Array((EXPORTS?EXPORTS.memory:MEM).buffer,p>>>0,l>>>0));return 0},
    __wbg_require_b4edbdcf3e2a1ef0:()=>toObj({require:(m)=>require(m)}),
    __wbg_set_08463b1df38a7e29:(t,k,v)=>{const o=obj(t);if(o instanceof Map||o instanceof Set)o.set(obj(k),obj(v));else o[obj(k)]=obj(v);return toObj(o)},
    __wbg_static_accessor_GLOBAL_THIS_a1248013d790bf5f:()=>toObj(globalThis),
    __wbg_static_accessor_GLOBAL_f2e0f995a21329ff:()=>toObj(globalThis),
    __wbg_static_accessor_SELF_24f78b6d23f286ea:()=>toObj(globalThis),
    __wbg_static_accessor_WINDOW_59fd959c540fe405:()=>toObj(undefined),
    __wbg_subarray_0f98d3fb634508ad:(a,s,e)=>toObj(obj(a).subarray(s>>>0,e>>>0)),
    __wbg_versions_276b2795b1c6a219:()=>toObj({node:process.version}),
    __wbindgen_cast_0000000000000001:(p,l)=>toObj(new Uint8Array((EXPORTS?EXPORTS.memory:MEM).buffer,p>>>0,l>>>0)),
    __wbindgen_cast_0000000000000002:(p,l)=>{if(process.env.QDBG&&l>1000000)console.error('[cast2] p',p,'l',l,'memlen',(EXPORTS?EXPORTS.memory.buffer:MEM.buffer).byteLength);return toObj(str(p,l))},
    __wbindgen_object_clone_ref:(i)=>toObj(obj(i)),
    __wbindgen_object_drop_ref:(i)=>{delete heap[i];return 0},
  };
  return {I,obj};
}

async function loadWasm(){
  const {I,obj}=buildImports();
  const {instance}=await WebAssembly.instantiate(WASM,{'./qoder_auth_wasm_bg.js':I,env:new Proxy({},{get:()=>()=>0}),wasi_snapshot_preview1:new Proxy({},{get:()=>()=>0})});
  EXPORTS=instance.exports;MEM=new Uint8Array(EXPORTS.memory.buffer);
  return {e:EXPORTS,obj};
}
function kh(e,s){const b=enc.encode(s);const p=e.__wbindgen_export2(b.length,1)>>>0;if(MEM.buffer!==e.memory.buffer)MEM=new Uint8Array(e.memory.buffer);new Uint8Array(e.memory.buffer).set(b,p);return [p,b.length]}
function readSlot(e,slot){const d=new DataView(e.memory.buffer);const p=d.getInt32(slot,true),l=d.getInt32(slot+4,true);return p&&l?new TextDecoder().decode(new Uint8Array(e.memory.buffer).subarray(p,p+l)):''}

// mint {encrypt_user_info,key} from WASM generate_runtime_auth_fields
function mintFields(e,uid,dtToken){
  const input=JSON.stringify({uid,security_oauth_token:dtToken,organization_id:'',organization_tags:[],data_policy_agreed:true});
  const [p,l]=kh(e,input);const ret=e.__wbindgen_export2(64,1)>>>0;
  e.generate_runtime_auth_fields(ret,p,l);
  const d=new DataView(e.memory.buffer);const rp=d.getInt32(ret,true),rl=d.getInt32(ret+4,true),ef=d.getInt32(ret+8,true);
  if(!rp||ef)throw new Error('mintFields failed');
  return JSON.parse(readSlot(e,ret));
}

async function signAndRequest(cfg,chatBody,backendId){
  const {e,obj}=await loadWasm();
  const auth=loadAuth(backendId||(cfg.region==='INTL'?'qoder-intl':'qoder-cn'))||{};
  const dtToken=auth.token,uid=auth.uid;
  const fields=mintFields(e,uid,dtToken);
  const ui=JSON.stringify({uid,encrypt_user_info:fields.encrypt_user_info,key:fields.key,organization_id:'',organization_tags:[],data_policy_agreed:true});
  const ret=e.__wbindgen_export2(32,1)>>>0;
  const [p1,l1]=kh(e,cfg.machineId),[p2,l2]=kh(e,cfg.ideVersion||'1.1.96-hotfix.8'),[p3,l3]=kh(e,ui),[p4,l4]=kh(e,JSON.stringify(cfg.product||{client_type:10,business_product:'app',business_type:'agent',scene:'app'}));
  e.qodercontext_new(ret,p1,l1,p2,l2,p3,l3,p4,l4);
  const ctx=new DataView(e.memory.buffer).getInt32(ret,true);
  if(!ctx)throw new Error('QoderContext create failed');
  const ret2=e.__wbindgen_export2(32,1)>>>0;
  const [u1,n1]=kh(e,cfg.baseUrl),[u2,n2]=kh(e,JSON.stringify(chatBody)),[u3,n3]=kh(e,cfg.modelKey||'fast'),[u4,n4]=kh(e,'system');
  e.qodercontext_prepareInferRequest(ret2,ctx,u1,n1,u2,n2,u3,n3,u4,n4);
  const rr=new DataView(e.memory.buffer).getInt32(ret2,true);
  if(!rr)throw new Error('prepareInferRequest failed');
  const hm=obj(e.requestresult_headers(rr));const headers={};if(hm instanceof Map)for(const [k,v] of hm)headers[k]=v;
  const bs=e.__wbindgen_export2(32,1)>>>0;e.requestresult_body(bs,rr);const body=readSlot(e,bs);
  const us=e.__wbindgen_export2(32,1)>>>0;e.requestresult_url(us,rr);const url=readSlot(e,us);
  const res=await fetch(url,{method:'POST',headers,body});
  return {status:res.status,text:await res.text()};
}

// ---------------- embedded router protocol ----------------
const {EventEmitter}=require('node:events');
// Region configs (extracted from the retired :8892 bridge, now in-process).
const REGIONS={
  'qoder-cn':{region:'CN',baseUrl:'https://gateway.qoder.com.cn',machineId:'13a6ae21-bef7-4f37-b91c-6f460d6de6ac',ideVersion:'1.1.96-hotfix.8',modelKey:'fast',product:{client_type:10,business_product:'app',business_type:'agent',scene:'app'}},
  'qoder-intl':{region:'INTL',baseUrl:'https://api2.qoder.sh',machineId:'13a6ae21-bef7-4f37-b91c-6f460d6de6ac',ideVersion:'1.1.96-hotfix.8',modelKey:'hmodel',product:{client_type:10,business_product:'app',business_type:'agent',scene:'app'}},
};
// Convert Qoder's nested SSE (`data:{"headers":...,"body":"<json>"}`) to standard OpenAI chunks.
function convertNested(text,model){
  const out=[];const id='qoder-'+Date.now();
  for(const line of text.split('\n')){
    const s=line.trim();if(!s.startsWith('data:'))continue;
    let o;try{o=JSON.parse(s.slice(5))}catch{continue}
    if(!o.body)continue;
    let ev;try{ev=JSON.parse(o.body)}catch{continue}
    if(ev.error||(ev.code&&ev.code!=='0')){
      out.push('data: '+JSON.stringify({error:{message:ev.message||JSON.stringify(ev)}})+'\n\n');continue;
    }
    const d=ev.choices&&ev.choices[0]&&ev.choices[0].delta||{};
    const delta={};if(d.content)delta.content=d.content;if(d.reasoning_content)delta.reasoning_content=d.reasoning_content;
    out.push('data: '+JSON.stringify({id,object:'chat.completion.chunk',created:Math.floor(Date.now()/1000),model:model||'auto',choices:[{index:0,delta,finish_reason:null}]})+'\n\n');
  }
  out.push('data: [DONE]\n\n');return out;
}
// 浏览器登录状态：读 <backendId>-browser.json，缺失/过期返回 null（回退旧 auth 文件）
function loadBrowser(backendId){
  try{
    const b=JSON.parse(fs.readFileSync(path.join(DIR,backendId+'-browser.json'),'utf8'));
    if(b&&b.token&&!(b.exp&&Date.now()/1000>=Number(b.exp)-60))return b;
  }catch{}
  return null;
}
function loadAuth(backendId){
  const b=loadBrowser(backendId);
  if(b&&b.token)return {token:b.token,uid:b.uid||b.userId};
  try{
    const a=JSON.parse(fs.readFileSync(path.join(DIR,'qoder-auth.json'),'utf8'));
    const region=REGIONS[backendId]?REGIONS[backendId].region:'CN';
    const r=a[region]||{};
    return r&&r.token?r:null;
  }catch{return null}
}
function loadCreds(){
  return loadAuth('qoder-cn')||loadAuth('qoder-intl');
}
// Mimic an http.ClientRequest: emit 'response' (with a data/end EventEmitter), then 'error'.
function request(bodyObj,backendId){
  const em=new EventEmitter();
  // http.ClientRequest-compatible no-ops (router calls setTimeout/destroy/end)
  em.setTimeout=function(){return em};
  em.destroy=function(err){if(err)em.emit('error',err);return em};
  em.end=function(){return em};
  (async()=>{
    try{
      const cfg=REGIONS[backendId]||REGIONS['qoder-cn'];
      const r=await signAndRequest(cfg,bodyObj);
      if(r.status!==200){em.emit('error',new Error('Qoder upstream HTTP '+r.status));return}
      const chunks=convertNested(r.text,bodyObj&&bodyObj.model);
      const up=new EventEmitter();up.statusCode=200;
      em.emit('response',up);
      setImmediate(()=>{
        for(const c of chunks)up.emit('data',Buffer.from(c));
        up.emit('end');
      });
    }catch(e){em.emit('error',e)}
  })();
  return em;
}
module.exports={signAndRequest,loadCreds,request};
