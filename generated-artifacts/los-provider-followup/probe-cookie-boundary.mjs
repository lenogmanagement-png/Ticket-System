import{chromium}from'/home/runner/workspace/node_modules/playwright-core/index.mjs';import{writeFileSync}from'node:fs';
const browser=await chromium.launch({executablePath:process.env.REPLIT_PLAYWRIGHT_CHROMIUM_EXECUTABLE||'/repl/tools/bin/chromium',headless:true,args:['--no-sandbox']});
const context=await browser.newContext();const events=[];try{
await context.addCookies([{name:'lenog_continuity_diagnostic',value:'noncredential',domain:'lenog-operating-system.replit.app',path:'/',secure:true,httpOnly:true,sameSite:'Lax'},{name:'lenog_continuity_diagnostic_none',value:'noncredential',domain:'lenog-operating-system.replit.app',path:'/',secure:true,httpOnly:true,sameSite:'None'}]);
const page=await context.newPage();
page.on('request',async r=>{if(!r.url().startsWith('https://lenog-operating-system.replit.app/api/.well-known/openid-configuration'))return;const headers=await r.allHeaders();events.push({kind:r.frame()===page.mainFrame()?'top_level':'iframe',markerCookieSent:(headers.cookie||'').includes('lenog_continuity_diagnostic='),noneMarkerCookieSent:(headers.cookie||'').includes('lenog_continuity_diagnostic_none='),secFetchSite:headers['sec-fetch-site']});});
await page.goto('https://lenog-operating-system.replit.app/api/.well-known/openid-configuration');
await page.goto('https://lenogticketingsys.replit.app/?login=admin',{waitUntil:'domcontentloaded'});
await page.evaluate(()=>{const f=document.createElement('iframe');f.src='https://lenog-operating-system.replit.app/api/.well-known/openid-configuration';document.body.append(f);});await page.waitForTimeout(3000);
const out={checkedAt:new Date().toISOString(),marker:'noncredential cookie only; no identity or auth cookie fabricated',events};writeFileSync('/home/runner/workspace/generated-artifacts/los-provider-followup/cookie-boundary.json',JSON.stringify(out,null,2));console.log(out);
}finally{await browser.close();}
