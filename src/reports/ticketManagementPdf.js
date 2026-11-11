import PDFDocument from 'pdfkit';
import { fileURLToPath } from 'node:url';
import { reportTimes } from './summaryPdf.js';

const asset = path => fileURLToPath(new URL(path, import.meta.url));
const palette = ['#17b89e','#1383a7','#d4ad08','#8b5cf6','#df4e86','#008563','#b45309','#2454d8'];
const green='#0b3d2e', teal='#0f766e', muted='#526b61', border='#d6e9e1';
const value = n => n===null || n===undefined ? 'Unavailable' : Number(n).toLocaleString('en-GB',{maximumFractionDigits:2});
const safe = v => v===null || v===undefined || String(v).trim()==='' ? 'Not recorded' : String(v);

// Dedicated vector report; the shared CAPA renderer and ISO exports remain unchanged.
export function ticketManagementPdf(report) {
  return new Promise((resolve,reject)=>{
    const doc=new PDFDocument({size:'A4',layout:'landscape',margin:30,bufferPages:true,
      info:{Title:'LENOG Ticketing Performance Summary',Author:'LENOG Management System',Subject:`${report.period} · ${report.indicator_title}`}});
    const chunks=[];doc.on('data',b=>chunks.push(b));doc.on('error',reject);doc.on('end',()=>resolve(Buffer.concat(chunks)));
    try {
      doc.registerFont('Body',asset('../capa-v2/fonts/DejaVuSans.ttf')).registerFont('Bold',asset('../capa-v2/fonts/DejaVuSans-Bold.ttf'));
      const W=doc.page.width-60, bottom=doc.page.height-48, times=reportTimes(new Date(report.generated_at));
      const details=[];
      let cursor=0;
      function text(s,x,y,w,size=8,face='Body',color=green,extra={}) {
        doc.font(face).fontSize(size).fillColor(color).text(safe(s),x,y,{width:w,lineGap:1,...extra});
      }
      function height(s,w,size=8) {return doc.font('Body').fontSize(size).heightOfString(safe(s),{width:w,lineGap:1});}
      function header(section,first=false) {
        doc.image(asset('../../public/images/lenog-shell-logo.png'),30,26,{fit:[35,40]});
        text('LENOG TICKETING MANAGEMENT',76,27,470,14,'Bold');
        text(first?'Ticketing Performance Summary':section,76,49,470,11,'Bold',teal);
        text(`Generated: ${times.kuching}`,555,29,W-525,7,'Body',muted);
        text(`Reporting period: ${report.period} · ${report.performance.group}`,30,76,W,8,'Bold');
        text(`${report.scope} · Department: ${report.filters.department||'All permitted departments'} · System: Ticketing`,30,90,W,7,'Body',muted);
        doc.moveTo(30,103).lineTo(30+W,103).strokeColor(border).lineWidth(.7).stroke();cursor=115;
      }
      function page(section) {doc.addPage({size:'A4',layout:'landscape',margin:30});header(section);}
      function card(x,y,w,h,title) {doc.roundedRect(x,y,w,h,6).fillAndStroke('#ffffff',border);text(title,x+12,y+9,w-24,9,'Bold');}
      function kpis(items,y,h=57) {
        const gap=10,w=(W-gap*(items.length-1))/items.length;
        items.forEach(([name,note],i)=>{const x=30+i*(w+gap);doc.roundedRect(x,y,w,h,5).fillAndStroke('#ffffff',border);doc.moveTo(x+7,y).lineTo(x+w-7,y).strokeColor(teal).lineWidth(2).stroke().lineWidth(.7);
          text(name,x+10,y+8,w-20,8,'Body',muted);text(note,x+10,y+31,w-20,15,'Bold',teal);
        });
      }
      function donut(rows,x,y,w,h,title,colors=palette) {
        card(x,y,w,h,title);
        const total=rows.reduce((n,r)=>n+r[1],0),cx=x+65,cy=y+77,r=39;
        doc.circle(cx,cy,r).lineWidth(17).strokeColor(border).stroke().lineWidth(.7);
        let angle=-Math.PI/2;
        const point=a=>[cx+r*Math.cos(a),cy+r*Math.sin(a)];
        rows.forEach((row,i)=>{
          if(row[1]>0 && total){const sweep=row[1]/total*Math.PI*2;
            // Short line segments provide crisp, portable vector arcs.
            const steps=Math.max(2,Math.ceil(sweep*36));doc.moveTo(...point(angle));for(let n=1;n<=steps;n++)doc.lineTo(...point(angle+sweep*n/steps));doc.lineWidth(17).strokeColor(colors[i%colors.length]).stroke().lineWidth(.7);angle+=sweep;}
        });
        text(value(total),cx-r,cy-9,r*2,15,'Bold',green,{align:'center'});
        let ly=y+33;
        for(let i=0;i<rows.length;i++) {
          const [label,n]=rows[i],labelW=w-161,labelH=height(`${label}: ${value(n)} (${total?(n/total*100).toFixed(1):'0'}%)`,labelW);
          if(ly+labelH>y+h-12){details.push({title,rows:rows.slice(i)});text('More in distribution detail',x+126,y+h-17,w-138,6,'Body',muted);break;}
          doc.rect(x+121,ly+2,6,6).fill(colors[i%colors.length]);text(`${label}: ${value(n)} (${total?(n/total*100).toFixed(1):'0'}%)`,x+133,ly,w-145,8);ly+=Math.max(17,labelH+3);
        }
        if(!total)text('No tickets',cx-r,cy+12,r*2,7,'Body',muted,{align:'center'});
      }
      function bars(rows,x,y,w,h,title) {
        card(x,y,w,h,title);let rowY=y+31;
        const max=rows.reduce((n,r)=>Math.max(n,r[1]),1);
        if(!rows.length)text('No data in this scope.',x+12,rowY,w-24,8,'Body',muted);
        for(let i=0;i<rows.length;i++) {
          const [label,n]=rows[i],labelW=w*.56,labelH=Math.max(14,height(label,labelW)),rh=labelH+5;
          if(rowY+rh>y+h-18){details.push({title,rows:rows.slice(i)});text(`${rows.length-i} more in distribution detail`,x+12,y+h-15,w-24,7,'Body',muted);break;}
          text(label,x+12,rowY,labelW,8);const bx=x+w*.64,bw=w*.24;
          doc.rect(bx,rowY+3,bw,7).fill('#eef6f2');if(n>0)doc.rect(bx,rowY+3,bw*n/max,7).fill(teal);
          text(value(n),bx+bw+5,rowY,w*.1-10,8,'Bold');rowY+=rh;
        }
      }
      function lineChart(points,keys,regression,x,y,w,h) {
        const vals=points.flatMap(p=>keys.map(k=>p[k])).filter(Number.isFinite);
        if(regression)vals.push(...[regression.from,regression.to].map(i=>regression.intercept+regression.slope*i));
        const max=Math.max(1,...vals),min=Math.min(0,...vals),left=x+38,right=x+w-15,top=y+10,base=y+h-24;
        const X=i=>left+(right-left)*(points.length<=1?.5:i/(points.length-1)),Y=n=>base-(n-min)/(max-min)*(base-top);
        for(let i=0;i<=4;i++){const n=min+(max-min)*i/4;doc.moveTo(left,Y(n)).lineTo(right,Y(n)).strokeColor(border).lineWidth(.5).stroke();text(value(n),x,Y(n)-4,31,7,'Body',muted,{align:'right'});}
        keys.forEach((key,k)=>{let connected=false;points.forEach((p,i)=>{if(p[key]===null || !Number.isFinite(p[key])){if(connected)doc.strokeColor(palette[k]).lineWidth(1.6).stroke();connected=false;return;}if(connected)doc.lineTo(X(i),Y(p[key]));else doc.moveTo(X(i),Y(p[key]));connected=true;});if(connected)doc.strokeColor(palette[k]).lineWidth(1.6).stroke();points.forEach((p,i)=>{if(Number.isFinite(p[key]))doc.circle(X(i),Y(p[key]),2.3).fill(palette[k]);});});
        if(regression){doc.moveTo(X(regression.from),Y(regression.intercept+regression.slope*regression.from)).lineTo(X(regression.to),Y(regression.intercept+regression.slope*regression.to)).dash(5,{space:4}).strokeColor(palette[3]).lineWidth(1.3).stroke().undash();}
        const stride=Math.max(1,Math.ceil(points.length/9));points.forEach((p,i)=>{if(i%stride===0||i===points.length-1)text(`${p.label}${p.partial?'*':''}`,X(i)-31,base+8,62,7,'Body',muted,{align:'center'});});
        if(!points.length)text('No elapsed reporting periods.',x+60,y+25,w-100,9,'Body',muted);
      }
      header('Executive dashboard',true);doc.addNamedDestination('executive');
      const t=report.totals;
      kpis([['Total Tickets',value(t.total||0)],['Completed Tickets',value(t.completed||0)],['Outstanding Tickets',value(t.open||0)],['Overdue Tickets',value(t.overdue||0)],['Near Due Tickets',value(t.near_due||0)],['Average Resolution Time',t.avg_hours_to_complete===null?'Unavailable':`${value(t.avg_hours_to_complete/24)} days`]],115);
      const half=(W-14)/2;
      donut(report.distributions.status,30,185,half,132,'Tickets by Status');
      donut(report.distributions.priority,44+half,185,half,132,'Tickets by Priority',report.distributions.priority.map(([label])=>({High:'#dc4545',Medium:'#d69a16',Low:'#17b89e'}[label]||teal)));
      bars(report.distributions.category,30,329,half,113,'Tickets by Category');
      bars(report.distributions.department,44+half,329,half,113,'Tickets by Department');
      card(30,454,W,85,`Ticket Completion Performance · ${report.completions.month}/${report.completions.year} · verified completions`);
      lineChart(report.completions.weeks.map(p=>({label:`${p.start_day}–${p.end_day}`,completed:p.completed})),['completed'],null,40,476,W-20,60);
      page('Performance analytics');doc.addNamedDestination('analytics');
      const selected=report.indicator,keys=selected==='volume'?['created','completed']:[selected];
      const regression=report.performance.regressions[selected==='volume'?'completed':selected];
      card(30,115,W,160,report.indicator_title);
      lineChart(report.performance.points,keys,regression,40,137,W-20,115);
      let lx=45;
      const legend=keys.map((k,i)=>[k==='resolution'?'Resolution (days)':k==='sla'?'SLA compliance (%)':k[0].toUpperCase()+k.slice(1),palette[i],false]);
      if(regression)legend.push([selected==='volume'?'Completed regression':'Performance regression',palette[3],true]);
      for(const [name,color,dash]of legend){if(dash)doc.dash(4,{space:3});doc.moveTo(lx,260).lineTo(lx+18,260).strokeColor(color).lineWidth(1.6).stroke().undash();text(name,lx+24,255,180,8,'Body',muted);lx+=name.length*5+42;}
      const interpretation=regression ? selected==='volume'
        ? `Completed volume ${Math.abs(regression.slope)<.01?'is steady':regression.slope>0?'is rising':'is falling'} across ${regression.samples} complete periods; compare with created volume to assess demand.`
        : `${regression.classification} across ${regression.samples} complete periods. Stable tolerance: ${value(regression.tolerance)} ${selected==='sla'?'percentage points':selected==='resolution'?'days':'tickets'} over the fitted range.`
        : 'Insufficient history for regression: at least three complete observed periods with measurements are required.';
      text(interpretation,30,285,W,8,'Bold',teal);
      kpis([['SLA Compliance',report.sla.compliance===null?'Unavailable':`${value(report.sla.compliance)}%`],['Resolved on Time',value(report.sla.on_time)],['Resolved Late',value(report.sla.late)],['Verified Resolution',report.sla.average_verified_days===null?'Unavailable':`${value(report.sla.average_verified_days)} days`]],310,55);
      const notes=`Scope: tickets registered in ${report.period}. Average resolution uses completion timestamps within that month; verified analytics require audit evidence. Dates: Asia/Kuching (UTC+8).\nSLA: High 5 / Medium 10 / Low 30 days; near due: final 20%. ${report.sla.assessed} resolved assessed; ${report.sla.unavailable} unassessed. Current outstanding: ${t.overdue||0} overdue, ${t.near_due||0} near due, ${report.sla.outstanding_unavailable} unassessable.\nTrends: period-end stock; * partial periods. Regression excludes partial/clipped periods and missing values. ${report.performance.excluded} historical tickets lack evidence; ${report.completions.excluded_unverified} unverified completions excluded.`;
      text(notes,30,377,W,7,'Body',muted);
      cursor=Math.max(410,377+height(notes,W,7)+7);
      function table(title,columns,rows,note) {
        const widths=columns.map(c=>c[1]),sum=widths.reduce((a,b)=>a+b,0);widths.forEach((v,i)=>widths[i]=v/sum*W);
        function heading(continued=false) {
          text(title.toUpperCase()+(continued?' (continued)':''),30,cursor,W,10,'Bold');cursor+=20;
          if(!continued && note){const h=height(note,W,8);if(cursor+h+40>bottom){page(title);cursor=115;}text(note,30,cursor,W,8,'Body',muted);cursor+=h+7;}
          const hh=Math.max(...columns.map((c,i)=>height(c[0],widths[i]-12,8)))+12;
          doc.rect(30,cursor,W,hh).fill(green);let x=30;
          columns.forEach((c,i)=>{text(c[0],x+6,cursor+5,widths[i]-12,8,'Bold','#ffffff');x+=widths[i];});cursor+=hh+3;
        }
        const required=20+(note?height(note,W,8)+7:0)+Math.max(...columns.map((c,i)=>height(c[0],widths[i]-12,8)))+15+24;
        if(cursor+required>bottom)page(title);heading();
        if(!rows.length){text('No records match this scope and these filters.',30,cursor,W,9,'Body',muted);cursor+=25;return;}
        for(const row of rows) {
          // The existing report's measured-line pagination strategy also handles
          // a single title longer than a whole page, without reducing font size.
          const lines=row.map((cell,i)=>{
            doc.font('Body').fontSize(8);const result=[];let line='';const limit=widths[i]-12;
            for(const word of safe(cell).split(/\s+/u)){
              if(line && doc.widthOfString(line+' '+word)>limit){result.push(line);line='';}
              if(doc.widthOfString(word)<=limit){line+=(line?' ':'')+word;continue;}
              for(const char of word){if(line && doc.widthOfString(line+char)>limit){result.push(line);line='';}line+=char;}
            }
            if(line||!result.length)result.push(line);return result;
          });
          let offset=0,count=Math.max(...lines.map(c=>c.length));
          const rh=count*12+12;
          if(rh<=bottom-180 && cursor+rh>bottom){page(title);heading(true);}
          while(offset<count){
            if(bottom-cursor<30){page(title);heading(true);}
            const take=Math.max(1,Math.min(count-offset,Math.floor((bottom-cursor-12)/12))),h=take*12+12;let x=30;
            doc.rect(30,cursor,W,h).fill('#f7faf9');
            lines.forEach((cell,i)=>{const part=cell.slice(offset,offset+take);if(offset&&i===0&&!part.length)part.push(safe(row[0]));part.forEach((line,j)=>text(line,x+6,cursor+5+j*12,widths[i]-12,8,'Body',green,{lineBreak:false,width:undefined}));x+=widths[i];});
            cursor+=h;doc.moveTo(30,cursor).lineTo(30+W,cursor).strokeColor(border).lineWidth(.5).stroke();offset+=take;
            if(offset<count){page(title);heading(true);}
          }
        }
        cursor+=18;
      }
      table('Ticket register — all matching pages',[['Ticket',.6],['Title',3],['Department',1.2],['Priority',.7],['Status',1],['Requested (MYT)',1.5],['Resolved (MYT)',1.5]],report.register.map(r=>[`#${r.id}`,r.title,r.department,r.priority,r.status,r.requested,r.resolved]),`${report.register.length} matching records · Register filter: ${report.filters.register_filter}; search: ${report.filters.register_q||'none'}. All sections use the selected reporting month and department.`);
      for(const detail of details){table(`${detail.title} — distribution detail`,[['Category / department / status',5],['Ticket count',1]],detail.rows);}
      const pages=doc.bufferedPageRange();
      for(let i=pages.start;i<pages.start+pages.count;i++){
        doc.switchToPage(i);doc.page.margins.bottom=0;const fy=doc.page.height-30;
        doc.moveTo(30,fy-9).lineTo(30+W,fy-9).strokeColor(border).stroke();
        text('LENOG | Executive dashboard',30,fy,W-200,7,'Body',muted,{goTo:'executive'});
        text('Performance analytics',230,fy,180,7,'Body',muted,{goTo:'analytics'});
        text(`Page ${i+1} of ${pages.count}`,30+W-90,fy,90,7,'Body',muted,{align:'right'});
      }
      doc.end();
    } catch(error){doc.destroy();reject(error);}
  });
}
