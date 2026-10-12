// User-requested permanent administrator. Use the preserved account identity,
// never a display name that another Portal user could claim.
export const PROTECTED_ADMIN = Object.freeze({
  id: 13,
  created_at: '2026-10-06 06:27:43',
});

export function isProtectedAdmin(user) {
  return user?.id === PROTECTED_ADMIN.id && user.created_at === PROTECTED_ADMIN.created_at;
}

export const PROTECTED_ADMIN_MESSAGE = 'This account is a permanent Admin. Its role and access cannot be removed.';

export function assertProtectedAdminAccess(users) {
  const account = users.find(isProtectedAdmin);
  if (account && (account.role !== 'admin' || account.status !== 'active' || account.deleted_at)) {
    throw new Error('Permanent Admin access must be preserved. Refusing an account downgrade; no automatic repair was attempted.');
  }
}
