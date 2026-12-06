'use strict';
/**
 * AutoClaw (Zhipu AutoGLM) embedded router adapter.
 * Reads refreshed access token (auto-refreshes when expired), sends the IDE's
 * managed-gateway chat request with X-Authorization + signed biz headers.
 * Protocol: 'autoclaw'.
 */
const fs=require('fs'),path=require('path'),https=require('https'),crypto=require('crypto');
const {EventEmitter}=require('node:events'),{execFileSync}=require('node:child_process');
const HOST='autoglm-acceleration-api.zhipuai.cn';
const APP_ID='100003',APP_KEY='38d2391985e2369a5fb8227d8e6cd5e5',PRODUCT='autoclaw';
const SYS='You are AutoClaw. Answer the user directly and concisely.';
const ACCESS=path.join(__dirname,'autoclaw-access.json');
const REFRESH=path.join(__dirname,'..','..','Mizuki-Lab','refresh-autoclaw.cjs');
function md5(s){return crypto.createHash('md5').update(s).digest('hex')}
function jwtExp(t){try{return JSON.parse(Buffer.from(t.split('.')[1],'base64url')).exp}catch{return 0}}
// 浏览器登录状态优先（<backendId>-browser.json），缺失/过期回退本地 access 文件
function loadBrowser(backendId){
  try{
    const b=JSON.parse(fs.readFileSync(path.join(__dirname,backendId+'-browser.json'),'utf8'));
    if(b&&(b.access||b.token)&&!(b.exp&&Date.now()/1000>=Number(b.exp)-60))return b;
  }catch{}
  return null;
}
function loadCreds(){
  const br=loadBrowser('autoclaw');
  if(br)return {access:br.access||br.token};
  try{
    const a=JSON.parse(fs.readFileSync(ACCESS,'utf8'));
    if(a.access&&jwtExp(a.access)>Date.now()/1000+60)return a;
  }catch{}
  try{execFileSync(process.execPath,[REFRESH],{timeout:30000,stdio:'ignore'});}catch{}
  try{const a=JSON.parse(fs.readFileSync(ACCESS,'utf8'));if(a.access)return a;}catch{}
  return null;
}
function headers(model,token){
  const ts=String(Math.floor(Date.now()/1000)),rid=crypto.randomBytes(8).toString('hex');
  return {'Content-Type':'application/json','Accept':'application/json','User-Agent':'AutoClaw/2.1.0 (win32-x64)',
    'X-Version':'2.1.0','X-Tm':'win32-x64','X-Product':PRODUCT,'X-Auth-Appid':APP_ID,'X-Auth-TimeStamp':ts,
    'X-Auth-Sign':md5(`${APP_ID}&${ts}&${APP_KEY}`),'X-Trace-Id':rid,'X-Request-Id':rid,'X-Request-Model':model,
    'X-Client-Type':'pc','x_trace_id':'autoclaw-desktop','X-Agent-Id':'main','X-Channel':'AutoClaw26','X-Lang':'zh-CN',
    'Origin':'http://localhost:18432','Referer':'http://localhost:18432/','X-Authorization':'Bearer '+token};
}
// Convert AutoClaw/OpenAI SSE to router's internal {choices:[{delta}]} JSON stream.
function convert(text,model){
  const out=[];const id='autoclaw-'+Date.now();
  for(const line of text.split('\n')){
    const s=line.trim();if(!s.startsWith('data:'))continue;
    const d=s.slice(5).trimStart();if(!d||d==='[DONE]')continue;
    let j;try{j=JSON.parse(d)}catch{continue}
    if(j.choices&&j.choices[0]){
      out.push(j);continue;
    }
    if(j.status==='queueing'||j.title){ // queue event -> error so router fails over
      out.push({error:{message:(j.title||'queued')+' '+(j.subtitle||'')}});
    }
  }
  return out;
}
function request(bodyObj,backendId){
  const em=new EventEmitter();
  em.setTimeout=function(){return em};
  em.destroy=function(err){if(err)em.emit('error',err);return em};
  em.end=function(){return em};
  (async()=>{
    try{
      const a=loadCreds();
      if(!a||!a.access)throw new Error('no AutoClaw credentials');
      const vm=bodyObj&&bodyObj.model;
      const model=(vm&&!['auto','autoclaw','opus','sonnet','haiku','fable','flash','reasoning'].includes(vm))?vm:'zai_auto';
      const messages=(bodyObj.messages||[]).map(m=>({role:m.role,content:typeof m.content==='string'?m.content:JSON.stringify(m.content)}));
      if(!messages.length||messages[0].role!=='system')messages.unshift({role:'system',content:SYS});
      const payload={model,stream:true,messages};
      const raw=JSON.stringify(payload);
      const text=await new Promise((resolve,reject)=>{
        const r=https.request({hostname:HOST,path:'/autoclaw-proxy/proxy/autoclaw/chat/completions',method:'POST',
          headers:{...headers(model,a.access),'Content-Length':Buffer.byteLength(raw)}},resp=>{
          let t='';resp.on('data',c=>t+=c);resp.on('end',()=>{
            if(resp.statusCode!==200)reject(new Error('AutoClaw HTTP '+resp.statusCode+' '+t.slice(0,120)));
            else resolve(t);
          });
        });r.on('error',reject);r.write(raw);r.end();
      });
      const chunks=convert(text,model);
      const up=new EventEmitter();up.statusCode=200;
      em.emit('response',up);
      setImmediate(()=>{
        for(const c of chunks)up.emit('data',Buffer.from('data: '+JSON.stringify(c)+'\n\n'));
        up.emit('data',Buffer.from('data: [DONE]\n\n'));up.emit('end');
      });
    }catch(e){em.emit('error',e)}
  })();
  return em;
}
module.exports={loadCreds,request};
