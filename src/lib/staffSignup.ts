/*
  Staff self-registration is limited to this email domain. Keep this the single
  source of truth for the allowed domain (change here if SMCS's domain differs).
  The SAME rule is enforced in the database (migration 0011, domain updated in
  0020, "+" rule added in 0043) so it can't be
  bypassed by calling the auth API directly, this constant is the UI half.
*/
export const STAFF_EMAIL_DOMAIN = "smcares.org";

export function isStaffEmail(email: string): boolean {
  return email.trim().toLowerCase().endsWith(`@${STAFF_EMAIL_DOMAIN}`);
}

// "name+tag@smcares.org" reaches the same mailbox as "name@smcares.org", so new
// sign-ups must use the plain address (one account per mailbox).
export function hasPlusTag(email: string): boolean {
  return email.includes("+");
}
