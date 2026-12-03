// Onboarding gate. Every signed-in user must have a full name, phone and
// instagram before using the app, and is asked for a profile picture. Email
// sign-ups supply name/phone/instagram at signup (so they only see the avatar
// step); Google sign-ins are walked through whichever fields they're missing.
// The avatar lives here (not on the signup form) because uploading it needs a
// session. The picture is optional for every account: "Skip for now" stamps
// profiles.avatar_prompt_dismissed_at to SNOOZE the prompt for 7 days, so an
// account with no picture is asked again at most once a week.
// A picture can always be added/changed from /profile.
export const ORDER = ["name", "phone", "instagram", "avatar"];

const AVATAR_SNOOZE_MS = 7 * 24 * 60 * 60 * 1000;

// Should the (skippable) picture step show for this user now?
export function avatarPromptDue(me) {
  if (!me || me.profile_picture) return false;              // already has a picture
  const snoozed = me.avatar_prompt_dismissed_at;            // last "Skip for now"
  if (snoozed && Date.now() - new Date(snoozed).getTime() < AVATAR_SNOOZE_MS) return false;
  return true;                                              // weekly reminder
}

export function firstMissing(me, includeAvatar) {
  const hasName = !!me?.full_name && me.full_name.trim().split(/\s+/).length >= 2;
  if (!hasName) return "name";
  if (!me?.phone) return "phone";
  if (!me?.instagram) return "instagram";
  if (includeAvatar && !me?.profile_picture) return "avatar";
  return null;
}

// Does this user still have an onboarding step to complete?
export function needsProfileSetup(me) {
  return !!me && firstMissing(me, avatarPromptDue(me)) !== null;
}
