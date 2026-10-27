// Review fields live in existing append-only workflow events. Names are captured
// at the decision, so later account renames cannot change who approved a report.
const savedReview = event => {
  try { const value=JSON.parse(event?.after_json).review;return value&&typeof value==='object'?value:null; }
  catch { return null; }
};
export const reviewDate = value => {
  const date=String(value??'').slice(0,10);
  if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||!Number.isFinite(Date.parse(date))||new Date(date).toISOString().slice(0,10)!==date)return null;
  return date.split('-').reverse().join('/');
};
export function reportDecisions(report) {
  const events=report.history||[],last=action=>[...events].reverse().find(action);
  const decision=last(event=>['approve','reject'].includes(event.action));
  const reset=last(event=>['reopen','submitReview'].includes(event.action));
  const candidate=decision&&(!reset||decision.id>reset.id)?decision:null;
  const current=candidate&&((candidate.action==='approve'&&['Approved','Closed'].includes(report.status))||(candidate.action==='reject'&&report.status==='In Progress'))?candidate:null;
  const approvalEvent=current?.action==='approve'&&['Approved','Closed'].includes(report.status)?current:null;
  const approval=approvalEvent?{...approvalEvent,actor_name:savedReview(approvalEvent)?.actorName||approvalEvent.actor_name}:null;
  const closure=report.status==='Closed'?last(event=>event.action==='close'):null;
  let closureRemarks='',approverComments='';
  const currentEvents=events.filter(event=>!reset||event.id>reset.id);
  for(const event of currentEvents){
    const review=savedReview(event);
    if(['approve','reject'].includes(event.action)){
      approverComments=review?.approverComments??event.note??'';
      closureRemarks=event.action==='approve'?(review?.closureRemarks??''):'';
    }else if(event.action==='close'&&report.status==='Closed'){
      closureRemarks=review?.closureRemarks??event.note??'';
      if(review&&Object.hasOwn(review,'approverComments'))approverComments=review.approverComments;
    }else if(event.action==='editReview'&&['Approved','Closed'].includes(report.status)&&review){
      closureRemarks=review.closureRemarks;approverComments=review.approverComments;
    }
  }
  // Historical events remain readable without inventing a missing approval.
  if(!['Approved','Closed'].includes(report.status))closureRemarks='';
  if(['Draft','Open','Pending Review'].includes(report.status))approverComments='';
  const status=current?(current.action==='approve'?'Approved':'Rejected / Returned for changes'):report.status==='Pending Review'?'Pending review':'Not recorded';
  return {approval,closure,current,status,closureRemarks,approverComments,
    approvedBy:approval?.actor_name||'',approvedById:approval?.actor_id??null,
    approvalDate:reviewDate(approval?.created_at),approvalTimestamp:approval?.created_at||'',
    decision:status,decisionBy:current?(savedReview(current)?.actorName||current.actor_name||''):'',decisionTimestamp:current?.created_at||''};
}

// Submission notes are separate from authenticated workflow decisions. Existing
// administrator review text remains authoritative when a decision supplies it.
export function reportPdfDetails(report) {
  const review=reportDecisions(report),fields=report.reportFields||{};
  return {...review,closureRemarks:review.closureRemarks||fields.closureRemarks||'',
    approverComments:review.approverComments||fields.comments||''};
}
