// Who can reach a door-staff row.
//
// A door-staff row belongs to an account by user id or by email, never by
// phone: a profile phone is not verified (anyone can type any number in
// Profile). The database enforces this (migration
// 20261210120000_staff_no_phone_linking.sql); these helpers only let the host
// see which staff rows nobody can reach yet.

export const isEmail = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(v || "").trim());

// A door-staff row with no email and no linked account.
export const staffNeedsEmail = (s) =>
  !!s && !s.user_id && !String(s.staff_email || "").trim();

export const STAFF_PHONE_ONLY_NOTE =
  "A phone number alone does not give this person access. Add their email, or give them the staff code.";
