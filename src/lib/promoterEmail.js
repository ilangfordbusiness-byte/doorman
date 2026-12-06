// The promoter email rule, in one place for the Promoters page and the event
// set-up form: a promoter's email is how commission reaches them, so it is
// required with a commission above 0 and optional with a commission of 0.
// The database enforces the same rule (trigger promoters_email_for_commission
// in supabase/migrations/20261206130000_promoter_email_optional.sql).
// No imports, so the unit tests load it as is.

export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// The database's message when a commission is set on a promoter with no email.
export const EMAIL_NEEDED = "Add this promoter's email before setting a commission.";

export function isEmailNeededError(err) {
  return /promoter's email before setting a commission|promoters_email_for_commission/
    .test(String(err?.message || err || ""));
}

// null when the email is acceptable for this commission, otherwise the
// messages to show: { title, description } for a toast, `inline` for a form.
// `commission` is what the host typed (a string or a number); an empty
// commission is NOT read as 0, the caller asks for a number first.
export function promoterEmailError(email, commission) {
  const clean = String(email ?? "").trim();
  if (clean) {
    return EMAIL_RE.test(clean)
      ? null
      : {
        title: "Check the promoter's email",
        description: "That email address doesn't look right.",
        inline: "That email address doesn't look right.",
      };
  }
  return Number(commission) > 0
    ? {
      title: "Promoter email required",
      description: "Enter the email they use for their DoorMan account, or set the commission to 0.",
      inline: EMAIL_NEEDED,
    }
    : null;
}
