import { fields,isoFields } from './capaV2Fixture.js';
export const narrative=(prefix,count)=>Array.from({length:count},(_,i)=>`${i+1}. ${prefix}${String(i+1).padStart(4,'0')} Retain the original inspection finding and verify the recorded control.`).join('\n');
const action=(type,n,description)=>({id:(type==='Corrective'?0:100)+n,action_type:type,action_number:n,description,assigned_name:`PIC ${type} ${n}`,due_date:`2026-11-${String(n+10).padStart(2,'0')}`,status:'Pending'});
export const baseReport={...fields,title:'Development pagination verification',capa_no:'001',date_issued:fields.dateIssued,root_cause:fields.rootCause,issuingDepartment:'HSE',status:'Open',reportFields:{...isoFields,preventiveRequired:'YES'},nativeActions:[action('Corrective',1,'Verify the corrective control.'),action('Preventive',1,'Prevent recurrence through inspection.')],history:[]};
export const closed=(report,closureRemarks,approverComments)=>({...report,status:'Closed',nativeActions:report.nativeActions.map(a=>({...a,status:'Completed'})),history:[{id:1,action:'approve',actor_id:2,actor_name:'Development Reviewer',created_at:'2026-10-26 09:00:00',after_json:JSON.stringify({review:{actorName:'Development Reviewer',approverComments:'Review completed',closureRemarks:''}})},{id:2,action:'close',actor_id:2,actor_name:'Development Reviewer',created_at:'2026-10-26 10:00:00',after_json:JSON.stringify({review:{closureRemarks,approverComments}})}]});
export const paginationSamples=[
 ['short',baseReport],
 ['five-lines',{...baseReport,description:narrative('PD',5)}],
 ['long-problem',{...baseReport,description:narrative('LONGPROBLEM',60)}],
 ['summaries-and-causes',{...baseReport,reportFields:{...baseReport.reportFields,impact:narrative('IMPACT',6),executiveSummary:narrative('EXEC',8),issueSummary:narrative('ISSUE',14)},root_cause:'• Preserve bullet formatting.\n\n'+narrative('CAUSE',14)}],
 ['long-actions',{...baseReport,nativeActions:[...Array.from({length:6},(_,i)=>action('Corrective',i+1,i===0?narrative('CA1',35):`CA${i+1} - Keep this separate corrective action.`)),action('Preventive',1,narrative('PA1',24)),action('Preventive',2,'PA2 - Keep this separate preventive action.')]}],
 ['extensive-closure',closed(baseReport,narrative('CLOSE',55),narrative('COMMENT',8))],
 ['extensive-four-plus',closed({...baseReport,description:narrative('PROBLEM',45),root_cause:narrative('ROOT',20),reportFields:{...baseReport.reportFields,impact:narrative('EFFECT',12),executiveSummary:narrative('SUMMARY',12),issueSummary:narrative('ISSUES',22)},nativeActions:[action('Corrective',1,narrative('CORRECTION',18)),action('Preventive',1,narrative('PREVENTION',18))]},narrative('CLOSURE',24),narrative('COMMENTS',40))]
];
