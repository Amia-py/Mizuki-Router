'use strict';
/**
 * Trae CN / Trae Global embedded router adapter.
 * Reads the login JWT + device decoded from each client's storage.json, sends
 * the IDE's cloud chat request, and converts Trae's `event:output` SSE into
 * standard OpenAI chunks. No Agent, no bridge process.
 *
 * Protocol: 'trae'. Used by router.cjs for backend ids trae-cn / trae-global.
 */
const fs=require('fs'),path=require('path'),https=require('https'),crypto=require('crypto');
const {EventEmitter}=require('node:events');

const REALMS={
  'trae-cn':{
    authFile:'trae-cn-auth.json', host:'trae-api-cn.mchost.guru',
    ua:'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) TRAE-SOLO-CN/0.1.69 Chrome/120.0.6099.291 Electron/28.2.10 Safari/537.36',
    defaultModel:'Doubao-Seed-2.1-Turbo',
  },
  'trae-global':{
    authFile:'trae-global-auth.json', host:'coresg-normal.trae.ai',
    ua:'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) TRAE-SOLO/0.1.69 Chrome/120.0.6099.291 Electron/28.2.10 Safari/537.36',
    defaultModel:'Dola-Seed-2.0-Code',
  },
};
const MACHINE='a1b2c3d4e5f60718293a4b5c6d7e8f90'; // fixed 32-hex, as the IDE registers
const APP='6eefa01c-1036-4c7e-9ca5-d891f63bfcd8';

// 浏览器登录状态：读 <backendId>-browser.json，缺失/过期返回 null（回退旧 auth 文件）
function loadBrowser(backendId){
  try{
    const b=JSON.parse(fs.readFileSync(path.join(__dirname,backendId+'-browser.json'),'utf8'));
    if(b&&b.token&&!(b.exp&&Date.now()/1000>=Number(b.exp)-60))return b;
  }catch{}
  return null;
}
function loadCreds(){
  return loadBrowser('trae-cn')||loadBrowser('trae-global')||(function(){
    try{
      const a=JSON.parse(fs.readFileSync(path.join(__dirname,'trae-cn-auth.json'),'utf8'));
      return a&&a.token?a:null;
    }catch{return null}
  })();
}
function ideHeaders(a,cfg){
  return {
    'Content-Type':'application/json',
    'Authorization':'Cloud-IDE-JWT '+a.token,
    'X-Cloudide-Token':a.token,
    'x-ide-token':a.token,
    'x-uid':a.userId,
    'x-app-id':APP,
    'x-device-id':a.device,
    'x-machine-id':MACHINE,
    'x-request-id':crypto.randomUUID(),
    'x-app-version':'0.1.69',
    'x-app-version-code':'20260917',
    'x-ide-version':'0.1.69',
    'x-ide-version-code':'20260917',
    'x-ide-version-type':'stable',
    'x-device-cpu':'AMD',
    'x-device-brand':'ASUS TUF Gaming A15 FA507RM_FA507RM',
    'x-device-type':'windows',
    'x-os-version':'Windows 10',
    'x-system-type':'Windows',
    'User-Agent':cfg.ua,
  };
}
// Convert Trae's event stream (id/event/data blocks) to OpenAI SSE chunks.
function convert(text,model){
  const out=[];const id='trae-'+Date.now();
  let event='';
  for(const line of text.split('\n')){
    const s=line.trim();
    if(s.startsWith('event:')){event=s.slice(6).trim();continue}
    if(!s.startsWith('data:'))continue;
    if(event&&event!=='output'){event='';continue}
    event='';
    let d;try{d=JSON.parse(s.slice(5))}catch{continue}
    if(d.error||d.code&&String(d.code)!=='0'){
      out.push('data: '+JSON.stringify({error:{message:d.message||JSON.stringify(d)}})+'\n\n');continue;
    }
    const delta={};
    if(d.response)delta.content=d.response;
    if(d.reasoning_content)delta.reasoning_content=d.reasoning_content;
    if(!Object.keys(delta).length)continue;
    out.push('data: '+JSON.stringify({id,object:'chat.completion.chunk',created:Math.floor(Date.now()/1000),
      model:model||'trae',choices:[{index:0,delta,finish_reason:null}]})+'\n\n');
  }
  out.push('data: [DONE]\n\n');
  return out;
}
function request(bodyObj,backendId){
  const em=new EventEmitter();
  em.setTimeout=function(){return em};
  em.destroy=function(err){if(err)em.emit('error',err);return em};
  em.end=function(){return em};
  (async()=>{
    try{
      const cfg=REALMS[backendId]||REALMS['trae-cn'];
      const auth=JSON.parse(fs.readFileSync(path.join(__dirname,cfg.authFile),'utf8'));
      if(!auth.token)throw new Error('no Trae token for '+backendId);
      const vm=bodyObj&&bodyObj.model;
      const model=(vm&&!['auto','trae','trae-cn','trae-global','flash','reasoning'].includes(vm))?vm:cfg.defaultModel;
      const messages=(bodyObj.messages||[]).map(m=>({role:m.role,content:[{type:'text',
        text:typeof m.content==='string'?m.content:JSON.stringify(m.content)}]}));
      const payload={
        messages, function:'chat_v3', config_name:model, model,
        stream:true, request_id:crypto.randomUUID(), session_id:crypto.randomUUID(),
        max_tokens:Number(bodyObj.max_tokens)>0?Math.min(bodyObj.max_tokens,8192):4096,
      };
      const raw=JSON.stringify(payload);
      const text=await new Promise((resolve,reject)=>{
        const r=https.request({hostname:cfg.host,path:'/api/agent/v3/llm_utils_chat',method:'POST',
          headers:{...ideHeaders(auth,cfg),'Content-Length':Buffer.byteLength(raw)}},resp=>{
          let t='';resp.on('data',c=>t+=c);resp.on('end',()=>{
            if(resp.statusCode!==200)reject(new Error('Trae upstream HTTP '+resp.statusCode+' '+t.slice(0,120)));
            else resolve(t);
          });
        });
        r.on('error',reject);r.write(raw);r.end();
      });
      const chunks=convert(text,model);
      const up=new EventEmitter();up.statusCode=200;
      em.emit('response',up);
      setImmediate(()=>{for(const c of chunks)up.emit('data',Buffer.from(c));up.emit('end')});
    }catch(e){em.emit('error',e)}
  })();
  return em;
}
module.exports={loadCreds,request};
