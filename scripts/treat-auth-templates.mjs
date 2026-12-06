#!/usr/bin/env node
// Gives the auth email templates in supabase/templates/ the same Gmail dark
// mode treatment as every other DoorMan email (supabase/functions/_shared/
// gmailDark.ts): pinned dark backgrounds and mid-tone text colours. The auth
// emails are sent by Supabase Auth, not by our edge functions, so they do not
// pass through email.ts and the treatment is stored in the files.
//
// Write a template with the plain DoorMan colours, then run:
//
//   node --experimental-strip-types scripts/treat-auth-templates.mjs
//
// A template that already has the treatment is left alone. Only style and
// class attributes and one <style> block change; the text, the links and the
// {{ .Variables }} are not touched. Push the result with push-auth-templates.mjs.
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gmailDarkMode } from '../supabase/functions/_shared/gmailDark.ts';

const dir = join(import.meta.dirname, '..', 'supabase', 'templates');
for (const name of (await readdir(dir)).filter((f) => f.endsWith('.html')).sort()) {
  const file = join(dir, name);
  const before = await readFile(file, 'utf8');
  const after = gmailDarkMode(before);
  if (after !== before) await writeFile(file, after);
  console.log(`${after === before ? 'unchanged' : 'treated  '} ${name}`);
}
