"""Playwright-based bridge for QwenWork INTL (Aliyun WAF bypass) with self-healing MaaS token.
- Passes WAF with a real Chrome browser session.
- Auto-mints a fresh MaaS access token via /api/desktop-sessions when expired,
  using the long-lived login JWT from auth-v2.dat (also through the WAF-passed browser).
- HTTP handler threads submit requests to the single browser thread via a queue.
"""
import json,sys,threading,time,os,queue,datetime
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
sys.path.insert(0,r'D:\KaiFa\wb-proxy\Mizuki-Router\tests')
from oscrypt_lib import get_key,dec
from playwright.sync_api import sync_playwright

PORT=int(os.environ.get('QWBRIDGE_PORT','8891'))
BASE='https://api1.qwenwork.ai'
MINT='https://gateway.qwenwork.ai/api/desktop-sessions'
TOKFILE=r'D:\KaiFa\wb-proxy\Mizuki-Router\backends\qwenwork-intl-key.json'
AUTHFILE=r'C:\Users\1\AppData\Roaming\QwenWork\auth-v2.dat'
LSFILE=r'C:\Users\1\AppData\Roaming\QwenWork\Local State'
CHROME=r'C:\Program Files\Google\Chrome\Application\chrome.exe'
UA='Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

req_q=queue.Queue(); resp_q=queue.Queue()
state={'ready':False,'token':''}

def login_jwt():
    try:
        a=json.loads(dec(open(AUTHFILE,'rb').read(),get_key(LSFILE)))
        return a['token']
    except Exception as e:
        print('[bridge] login jwt err',str(e)[:100],flush=True);return ''

def save_token(tok,base,exp,sid):
    d={'token':tok,'baseUrl':base,'exp':exp,'session':sid}
    json.dump(d,open(TOKFILE,'w'),ensure_ascii=False,indent=2)
    state['token']=tok
    print('[bridge] minted new MaaS token exp',datetime.datetime.fromtimestamp(exp/1000).strftime('%H:%M:%S'),flush=True)

def current_valid():
    try:
        d=json.load(open(TOKFILE))
        return d.get('exp',0)>time.time()*1000+60000  # 1min buffer
    except:return False

def browser_loop():
    pw=sync_playwright().start()
    browser=pw.chromium.launch(executable_path=CHROME,headless=True,args=['--no-sandbox','--disable-blink-features=AutomationControlled'])
    ctx=browser.new_context(user_agent=UA)
    page=ctx.new_page()
    try:page.goto(BASE+'/v1/models',timeout=30000,wait_until='domcontentloaded')
    except Exception:pass
    page.wait_for_timeout(6000)
    print('[bridge] browser ready cookies',[c['name'] for c in ctx.cookies()],flush=True)
    # Mint on startup if current token invalid
    if not current_valid():
        print('[bridge] token expired on startup, minting...',flush=True)
        mint_js="""async (tok) => {
          const r=await fetch('%s',{method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer '+tok,'Accept':'application/json'},body:'{}'});
          return {status:r.status,body:await r.text()};
        }""" % MINT
        try:
            m=page.evaluate(mint_js,login_jwt())
            if m['status'] in (200,201):
                j=json.loads(m['body'])
                save_token(j['access_token'],j.get('base_url',BASE),j['expires_at_ms'],j.get('session_id',''))
            else:print('[bridge] mint failed HTTP',m['status'],m['body'][:100],flush=True)
        except Exception as e:print('[bridge] mint err',str(e)[:150],flush=True)
    state['ready']=True
    state['token']=json.load(open(TOKFILE)).get('token','') if os.path.exists(TOKFILE) else ''
    fetch_js="""async ({tok,url,payload}) => {
      const r = await fetch(url, {method:'POST', headers:{'Content-Type':'application/json','Authorization':'Bearer '+tok}, body: JSON.stringify(payload)});
      return {status:r.status, body:await r.text()};
    }"""
    while True:
        item=req_q.get()
        if item is None:break
        url,payload,tok=item
        # Re-mint if token expired (check in browser thread)
        if not current_valid():
            print('[bridge] token expired, re-minting...',flush=True)
            try:
                m=page.evaluate(mint_js,login_jwt())
                if m['status'] in (200,201):
                    j=json.loads(m['body']);save_token(j['access_token'],j.get('base_url',BASE),j['expires_at_ms'],j.get('session_id',''))
                    tok=state['token']
            except Exception as e:print('[bridge] re-mint err',str(e)[:100],flush=True)
        try:res=page.evaluate(fetch_js,{'tok':tok,'url':url,'payload':payload})
        except Exception as e:res={'status':502,'body':json.dumps({'error':str(e)[:200]})}
        resp_q.put(res)

def get_tok():return state['token'] or (json.load(open(TOKFILE)).get('token','') if os.path.exists(TOKFILE) else '')
def call(url,payload):
    req_q.put((url,payload,get_tok()))
    return resp_q.get(timeout=120)

class H(BaseHTTPRequestHandler):
    def log_message(self,*a):pass
    def do_GET(self):
        if self.path=='/health':
            self.send_response(200);self.send_header('Content-Type','application/json');self.end_headers()
            self.wfile.write(json.dumps({'ok':True,'backend':'qwenwork-intl-bridge','browser':state['ready'],'tokenValid':current_valid()}).encode())
        else:self.send_response(404);self.end_headers()
    def do_POST(self):
        n=int(self.headers.get('Content-Length','0'));raw=self.rfile.read(n)
        try:payload=json.loads(raw)
        except:self.send_response(400);self.end_headers();return
        if payload.get('model') in (None,'auto','qwenwork'):payload['model']='flash'
        url=BASE+'/v1/chat/completions' if ('chat/completions' in self.path or self.path=='/') else self.path
        try:
            res=call(url,payload);self.send_response(res['status'])
            self.send_header('Content-Type','application/json');self.end_headers()
            self.wfile.write(res['body'].encode('utf8','ignore'))
        except Exception as e:
            self.send_response(502);self.send_header('Content-Type','application/json');self.end_headers()
            self.wfile.write(json.dumps({'error':str(e)[:200]}).encode())

if __name__=='__main__':
    threading.Thread(target=browser_loop,daemon=True).start()
    print('[bridge] starting HTTP on',PORT,flush=True)
    ThreadingHTTPServer(('127.0.0.1',PORT),H).serve_forever()
