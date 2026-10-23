// Development asset preparation only. The uploaded original is never modified.
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { PDFDocument, PDFName, decodePDFRawStream } from 'pdf-lib';
if(process.env.NODE_ENV==='production'||['1','true'].includes(process.env.REPLIT_DEPLOYMENT))throw new Error('Development asset preparation only.');
const source='capa-report-templates/LENOG-ISO-OPN-F06-012 CAPA Report ref.pdf';
const bytes=readFileSync(source),pdf=await PDFDocument.load(bytes),page=pdf.getPage(0);
let content=Buffer.from(decodePDFRawStream(page.node.lookup(PDFName.of('Contents'))).decode()).toString('latin1');
// Remove only the example closure assertion. Retain the actual Closure Remarks label.
if(!content.includes('[(Closure )-5(Re)4(ma)-4(rk)6(s NC c)-4(losed)] TJ'))throw new Error('Master changed; inspect it before regenerating the asset.');
content=content.replace('[(Closure )-5(Re)4(ma)-4(rk)6(s NC c)-4(losed)] TJ','[(Closure Remarks)] TJ');
// Replace the fixed page count during generation, in its original position.
content=content.replace(/BT\s+\/F1 7\.98 Tf[\s\S]*?ET/g,block=>block.includes('768.06 Tm')?'':block);
// The font number may change when Word exports. Match only page-counter baselines.
content=content.replace(/BT\s+[^]*?ET/g,block=>/1 0 0 1 [\d.]+ 768\.06 Tm/.test(block)?'':block);
page.node.set(PDFName.of('Contents'),pdf.context.register(pdf.context.flateStream(Buffer.from(content,'latin1'))));
writeFileSync('src/capa-v2/template/iso-master.pdf',await pdf.save());
writeFileSync('src/capa-v2/template/provenance.json',JSON.stringify({source,sha256:createHash('sha256').update(bytes).digest('hex'),pages:1,pageSize:[595.44,841.68],documentNumber:null,effectiveDate:null,issueNumber:null,revision:null,company:'LENOG SDN BHD',registration:'202201045674',asset:'iso-master.pdf',preparation:'Original PDF vectors, embedded fonts and logo retained. Only NC closed sample assertion and fixed page-counter text removed. Original source is unchanged. All four document-control values are blank in the supplied master.'},null,2)+'\n');
