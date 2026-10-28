import {chromium} from '/home/runner/workspace/node_modules/playwright-core/index.mjs';
import {randomBytes,createHash}from'node:crypto';import{writeFileSync,readFileSync}from'node:fs';
const folder='/home/runner/workspace/generated-artifacts/los-provider-followup/';
const meta=JSON.parse(readFileSync(folder+'discovery.json','utf8'));
const browser=await chromium.launch({executablePath:process.env.REPLIT_PLAYWRIGHT_CHROMIUM_EXECUTABLE||'/repl/tools/bin/chromium',headless:true,args:['--no-sandbox']});
const context=await browser.newContext();
const safeUrl=value=>{const u=new URL(value);return{origin:u.origin,path:u.pathname,prompt:u.searchParams.get('prompt'),scope:u.searchParams.get('scope'),error:u.searchParams.get('error')};};
const authUrl=(offline=false)=>{const u=new URL(meta.authorization_endpoint);u.search=new URLSearchParams({client_id:process.env.SSO_CLIENT_ID,redirect_uri:'https://lenogticketingsys.replit.app/api/auth/lenog/callback',response_type:'code',scope:offline?'openid email profile offline_access':'openid email profile los:systems',prompt:'none',state:randomBytes(24).toString('base64url'),nonce:randomBytes(24).toString('base64url'),code_challenge:createHash('sha256').update(randomBytes(32)).digest('base64url'),code_challenge_method:'S256'});return u.href;};
const out={checkedAt:new Date().toISOString(),authenticated:false,cases:[]};
try{
 for(const kind of ['top_level_prompt_none','iframe_prompt_none','top_level_offline_access']){
  const page=await context.newPage();const events=[];
  page.on('response',async r=>{const u=new URL(r.url());if(u.origin!==new URL(meta.issuer).origin)return;if(u.pathname.includes('/oidc/authorize')||u.pathname.includes('/__clerk/v1/environment')||u.pathname==='/authorize'){
   let body;if(u.pathname.endsWith('/approve'))try{const d=await r.json();body={error:d.error,loginRequired:d.loginRequired,redirectTo:d.redirectTo?safeUrl(d.redirectTo):null};}catch{}
   events.push({url:safeUrl(r.url()),status:r.status(),body});
  }});
  page.on('pageerror',e=>events.push({pageError:e.message.slice(0,350)}));
  page.on('console',m=>{if(m.type()==='error')events.push({consoleError:m.text().replace(/https?:\/\/[^\s]+/g,'[URL]').slice(0,350)});});
  await page.route('https://lenogticketingsys.replit.app/api/auth/lenog/callback?*',route=>{const u=safeUrl(route.request().url());events.push({callback:u});return route.fulfill({status:200,contentType:'text/html',body:'<p>Diagnostic callback intercepted; no application login or data change.</p>'});});
  if(kind==='iframe_prompt_none'){
   await page.goto('https://lenogticketingsys.replit.app/?login=admin',{waitUntil:'domcontentloaded'});
   await page.evaluate(url=>{const frame=document.createElement('iframe');frame.id='los-probe';frame.src=url;document.body.append(frame);},authUrl());
  }else await page.goto(authUrl(kind.includes('offline')),{waitUntil:'domcontentloaded'});
  await page.waitForTimeout(14000);
  const frames=[];for(const f of page.frames()){let text='';try{text=(await f.locator('body').innerText({timeout:2000})).slice(0,700);}catch{}frames.push({url:safeUrl(f.url()),text});}
  out.cases.push({kind,events,frames,cookies:(await context.cookies()).map(({name,domain,path,expires,httpOnly,secure,sameSite})=>({name,domain,path,expires,httpOnly,secure,sameSite}))});
  await page.close();
 }
 writeFileSync(folder+'browser-probes.json',JSON.stringify(out,null,2));console.log(JSON.stringify(out,null,2));
}finally{await browser.close();}
