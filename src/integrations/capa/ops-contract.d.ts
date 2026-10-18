/** Wire types only. No runtime client or authentication implementation. */
export interface CorrectiveAction { action: string; byWhom: string; byDate: string; }
export interface PreventiveAction extends CorrectiveAction { specific: string; measurable: string; achievable: string; relevant: string; timeBound: string; }
export interface CapaReport {
  id: number;
  capaNo: string;
  runningNumber: number;
  dateIssued: string;
  capaType: string;
  issuedBy: string;
  issuedTo: string;
  nonconformityDescription: string;
  status: string;
  dateClosed: string | null;
  sourceOfProblem: string | null;
  reportDate: string | null;
  problemDescription: string | null;
  impactDepartment: string | null;
  errorDetectedBy: string | null;
  clientPicNames: string | null;
  dateOfOccurrence: string | null;
  problemIdentifiedBy: string | null;
  eventTitle: string | null;
  eventType: string | null;
  impactsForClient: string | null;
  impactsForLenog: string | null;
  teamTenureCapacity: string | null;
  executiveSummary: string | null;
  controlFailures: string | null;
  rootCause: string | null;
  correctiveActions: CorrectiveAction[] | null;
  preventiveRequired: boolean;
  preventiveActions: PreventiveAction[] | null;
  closureRemarks: string | null;
  closureBullets: string | null;
  approvedByName: string | null;
  approvedByTitle: string | null;
  approvedDate: string | null;
  approverComments: string | null;
  createdAt: string;
  updatedAt: string;
}
export interface Capabilities {
  approvalProgress: "not_tracked";
  approvalFields: "recorded_report_fields_only";
  attachments: "not_linked_to_capa";
  commentThreads: "not_tracked";
  comments: "approverComments_field_only";
  activityHistory: "not_tracked";
  auditHistory: "not_tracked";
}
export interface Pagination { page: number; pageSize: number; total: number; totalPages: number; }
export interface ListResponse { data: CapaReport[]; pagination: Pagination; capabilities: Capabilities; }
export interface DetailResponse { data: CapaReport; capabilities: Capabilities; }
export interface ApiError { error: string; }
export interface ListQuery { page?: string; pageSize?: string; q?: string; status?: "Open" | "Closed"; capaType?: string; issuedBy?: string; issuedTo?: string; dateIssuedFrom?: string; dateIssuedTo?: string; }
// Dates are strings; action byDate can be legacy text. Read endpoints do not repair stored JSON.
