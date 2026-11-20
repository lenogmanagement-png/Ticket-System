// Development-only demonstration. All users, sessions and tickets live in a new
// temporary fixture. No workspace database or external identity service is used.
import { createServer, request as httpRequest } from 'node:http';
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isolatedApp } from '../test/isolatedApp.js';
import { issueFixtureSession } from '../test/fixtureSession.js';
import { publishedRuntime } from '../src/ssoDeployment.js';

export async function startFocalDemo({ port = 5099 } = {}) {
  if (publishedRuntime()) throw new Error('The focal demo cannot run in a production/deployment runtime.');
  const cleanup = [];
  const app = await isolatedApp({ after: fn => cleanup.push(fn) });
  let proxy;
  const stop = async () => {
    if (proxy?.listening) await new Promise(resolve => proxy.close(resolve));
    for (const fn of cleanup.splice(0).reverse()) await fn();
  };
  try {
    app.db.prepare(`INSERT INTO users(id,name,email,password_hash,role,ticketing_scope) VALUES
      (1,'Demo Admin','admin@synthetic.invalid','unused','admin','super_admin'),
      (2,'Demo Employee','employee@synthetic.invalid','unused','user','legacy'),
      (3,'Demo Focal','focal@synthetic.invalid','unused','user','legacy')`).run();
    const sessions = Object.fromEntries(['admin','employee','focal'].map((role,i) => [role,issueFixtureSession(app.db,i+1,app.secret).split('=')[1]]));
    for (const system of ['hr','crm','project-hub']) {
      const ticket = app.db.prepare('INSERT INTO tickets(title,description,created_by,system_category_id) VALUES(?,?,2,?)')
        .run(`DEMO ${system} request`,'Synthetic ticket submitted by Demo Employee.',system);
      app.db.prepare("INSERT INTO ticket_events(ticket_id,action,to_status,actor_id,note) VALUES(?,'submit','New',2,'Synthetic demonstration only')").run(ticket.lastInsertRowid);
    }
    const index = app.root + '/public/index.html';
    writeFileSync(index, readFileSync(index,'utf8').replace('<body>', '<body><aside style="padding:12px;background:#fff3cd;color:#332600">ISOLATED SYNTHETIC DEMO — no real accounts or tickets. <a href="/demo">Switch demo account</a></aside>'));
    await app.start();
    proxy = createServer((req,res) => {
      res.setHeader('Cache-Control','no-store');
      if (req.url === '/demo' && req.method === 'GET') {
        res.setHeader('Content-Type','text/html; charset=utf-8');
        res.end(`<!doctype html><html lang="en"><meta name="viewport" content="width=device-width"><title>Isolated focal demonstration</title><body style="font:18px system-ui;max-width:720px;margin:32px auto;padding:16px"><h1>Isolated focal demonstration</h1><p>All accounts and tickets are synthetic and disposable. This app has no production database or Portal connection.</p><p>First continue as Demo Admin. Open User Management → Manage Users → Demo Focal → Ticketing systems. Assign Project Hub and HR as Primary and save. CRM remains an unrelated system for checking access boundaries. Return here to continue as Demo Focal and inspect My System Tickets.</p><p>To update or revoke access, return as Demo Admin, change the system selections to Primary, Backup or Not assigned, and save. Reload the focal view after switching back. Demo Focal's shared role remains User.</p>${['admin','employee','focal'].map(role=>`<form method="post" action="/demo/as/${role}" style="margin:16px 0"><button style="padding:12px">Continue as Demo ${role[0].toUpperCase()+role.slice(1)}</button></form>`).join('')}<p>Sessions last one hour. Restart this demonstration to reset its synthetic data. It never copies or changes existing preview data.</p></body></html>`);
        return;
      }
      const match = /^\/demo\/as\/(admin|employee|focal)$/.exec(req.url);
      if (match && req.method === 'POST') {
        res.writeHead(303,{'Set-Cookie':`lenog_focal_demo=${sessions[match[1]]}; HttpOnly; SameSite=Lax; Path=/`,Location:match[1]==='admin'?'/?view=users':'/?view=tickets'}); res.end(); return;
      }
      const cookie = (req.headers.cookie || '').split(';').map(c=>c.trim()).find(c=>c.startsWith('lenog_focal_demo='));
      if (!cookie || !Object.values(sessions).includes(cookie.slice('lenog_focal_demo='.length))) { res.writeHead(303,{Location:'/demo'});res.end();return; }
      // Never forward real Preview/Portal cookies or Authorization headers.
      const headers = {...req.headers,cookie:'connect.sid='+cookie.slice('lenog_focal_demo='.length)};
      delete headers.authorization;
      const upstream = httpRequest(app.origin+req.url,{method:req.method,headers}, response => {
        const headers = {...response.headers};
        if (headers['set-cookie']) headers['set-cookie'] = headers['set-cookie'].map(c=>c.replace(/^connect\.sid=/,'lenog_focal_demo='));
        res.writeHead(response.statusCode,headers);response.pipe(res);
      });
      upstream.on('error',()=>{res.writeHead(502);res.end('Synthetic demonstration unavailable.');});req.pipe(upstream);
    });
    await new Promise((resolve,reject)=>{proxy.once('error',reject);proxy.listen(port,'0.0.0.0',resolve);});
    return { origin:`http://127.0.0.1:${proxy.address().port}`, stop, root:app.root };
  } catch (error) { await stop();throw error; }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const demo = await startFocalDemo();
  console.log(`Synthetic focal demo ready on port 5099: ${demo.origin}/demo. Open port 5099 in Replit Preview. No real data is connected.`);
  for (const signal of ['SIGTERM','SIGINT']) process.once(signal,()=>demo.stop().then(()=>process.exit(0)));
}
