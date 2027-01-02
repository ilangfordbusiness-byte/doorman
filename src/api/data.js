// DoorMan data layer (entities.filter/create/update/subscribe, auth.me,
// functions.invoke, Core.UploadFile) implemented on Supabase. All schema
// translation lives here — pages keep speaking the legacy field names
// (cover_image, host_email, price, sender_name, ...) while the database
// speaks the new ones (cover_image_url, host_id, price_minor, joins).
import { supabase, SUPABASE_URL, SUPABASE_ANON_KEY } from "./client";
// The phone library (libphonenumber, ~35 KB gzipped) loads only when a phone
// number is actually written or matched, not on every page load.
const normalizePhone = async (v) => (await import("@/lib/phone")).normalizePhone(v);
import { appBaseUrl } from "@/lib/appUrl";
import {
  isNative, openInAppBrowser, onBrowserFinished, appleAuthorize, NATIVE_AUTH_CALLBACK, authStorage,
} from "@/lib/native";
import { BINDING_FIELD, createBinding, loadBinding, clearBinding } from "@/lib/signupBinding";
import { getStoredPushToken, setStoredPushToken, clearStoredPushToken } from "@/lib/pushToken";

// ---------------------------------------------------------------------------
// Session + lookups
// ---------------------------------------------------------------------------
let cachedUid = null;

async function uid() {
  if (cachedUid) return cachedUid;
  const { data } = await supabase.auth.getSession();
  cachedUid = data.session?.user?.id ?? null;
  return cachedUid;
}

supabase.auth.onAuthStateChange((_event, session) => {
  cachedUid = session?.user?.id ?? null;
  emailToId.clear();
  blockedCache = null;
});

const emailToId = new Map();

// Where the sign-up secret lives until the confirmation link comes back:
// Preferences in the iOS app (the WebView's own storage can be evicted),
// localStorage on the web.
function bindingStorage() {
  return isNative() ? authStorage : window.localStorage;
}

// Lookups already on the wire, so two callers asking for the same email at
// once (the friends list reads sent and received requests together) share one.
const idLookups = new Map();

async function resolveUserId(email) {
  if (!email) return null;
  const key = String(email).toLowerCase();
  if (emailToId.has(key)) return emailToId.get(key);
  // The signed-in user's own email is in the session: no lookup needed. Pages
  // filter by their own email a lot (friends, requests, tickets).
  const { data: auth } = await supabase.auth.getSession();
  const self = auth.session?.user;
  if (self?.email && self.email.toLowerCase() === key) {
    emailToId.set(key, self.id);
    return self.id;
  }
  if (!idLookups.has(key)) {
    idLookups.set(key, (async () => {
      const { data } = await supabase
        .from("profiles").select("id").eq("email", key).maybeSingle();
      const id = data?.id ?? null;
      if (id) emailToId.set(key, id);
      return id;
    })().finally(() => idLookups.delete(key)));
  }
  return idLookups.get(key);
}

const minorToMajor = (m) => (m == null ? m : Number(m) / 100);
const hhmm = (t) => (typeof t === "string" ? t.slice(0, 5) : t);
const throwOn = (error) => {
  if (error) throw new Error(error.message || String(error));
};

// The web app can go live a moment before the database migration that adds a
// column it reads (the two deploy separately). Postgres answers 42703 for a
// column that does not exist yet; reads that name such a column retry once
// without it (see fallbackSelect), so event pages never break in that window.
const isMissingColumn = (error) => !!error && String(error.code) === "42703";

// ---------------------------------------------------------------------------
// Entity definitions: select shape, old<->new mapping, filter-key translation
// ---------------------------------------------------------------------------
const PROFILE_JOIN = "email, full_name, avatar_url";

// A deleted account is anonymised in place by the deleteAccount edge function:
// its email becomes a <...>@deleted.doorman tombstone and its name "Deleted user".
// We hide such accounts from social surfaces (friends, chat, activity, co-hosts,
// DJ lineup, search) so they disappear instead of lingering as "Deleted user".
const isDeletedEmail = (email) => /@deleted\.doorman$/i.test(String(email || ""));
const isDeletedProfile = (p) => !!p && (isDeletedEmail(p.email) || p.full_name === "Deleted user");

// Users the signed-in user has blocked (App Store Guideline 1.2). Their events,
// chat messages and profiles are hidden from lists and search, like deleted
// accounts above. A direct link still opens (the page shows a "blocked"
// banner), so a ticket the blocker already holds keeps working. The database
// itself stops a blocked pair from sending friend requests.
// Cached as a promise, so callers that start together share one request.
let blockedCache = null;
async function loadBlockedSets() {
  const me = await uid();
  if (!me) {
    blockedCache = null; // nothing to keep until someone signs in
    return { ids: new Set(), emails: new Set() };
  }
  const { data } = await supabase
    .from("user_blocks").select("blocked_id, blocked:profiles!user_blocks_blocked_id_fkey(email)")
    .eq("blocker_id", me);
  return {
    ids: new Set((data ?? []).map((b) => b.blocked_id)),
    emails: new Set((data ?? []).map((b) => b.blocked?.email?.toLowerCase()).filter(Boolean)),
  };
}
function blockedSets() {
  if (!blockedCache) {
    // A failed load is not kept, so the next call asks again.
    blockedCache = loadBlockedSets().catch((e) => { blockedCache = null; throw e; });
  }
  return blockedCache;
}
const isBlockedEmail = (sets, email) => !!email && sets.emails.has(String(email).toLowerCase());

const ENTITIES = {
  Event: {
    table: "events",
    // Location columns (venue_name/address/venue_lat/venue_lng) are intentionally
    // absent: their client SELECT grant is revoked so a hidden event can't leak
    // them. They're fetched (masked) via get_events_location and merged in enrich.
    select: `id, host_id, business_id, title, cover_image_url, date, start_time,
      end_time, timezone, dress_code,
      description, entry_notes, instagram, is_public, discoverable, capacity,
      requests_open, plus_one_allowed, status, is_paid, currency, fee_mode,
      visibility, lineup_style, live_qr, hide_location_until_approved,
      slug, fee_percent, fee_fixed_minor, created_at, updated_at,
      host:profiles!events_host_id_fkey(${PROFILE_JOIN}),
      co_host_rows:event_co_hosts(id, email, status, user_id,
        profile:profiles(full_name, avatar_url, email)),
      dj_rows:event_dj_lineup(id, dj_user_id, dj_name, set_time, sort_order,
        profile:profiles(full_name, avatar_url, email))`,
    toApp(r) {
      const djLineup = (r.dj_rows ?? [])
        .map((d) => {
          // A linked DJ who deleted their account: drop the link and fall back to
          // the host-entered name (never show "Deleted user" in the lineup).
          const deleted = isDeletedProfile(d.profile);
          return {
            id: d.id,
            user_id: deleted ? null : d.dj_user_id,
            // The host-entered name wins, even when linked to an account — the
            // host can display a DJ under any name and still link their profile.
            // Fall back to the linked account's name only if no name was set.
            name: d.dj_name || (deleted ? "" : d.profile?.full_name) || "",
            picture: deleted ? "" : (d.profile?.avatar_url || ""),
            set_time: d.set_time || "",
            sort_order: d.sort_order ?? 0,
          };
        })
        .sort((a, b) => a.sort_order - b.sort_order);
      // Hide co-hosts whose account was deleted.
      const coHosts = (r.co_host_rows ?? [])
        .filter((c) => !isDeletedProfile(c.profile))
        .map((c) => ({
          email: c.email,
          name: c.profile?.full_name || c.email,
          picture: c.profile?.avatar_url || "",
          status: c.status,
        }));
      return {
        ...base(r),
        title: r.title,
        cover_image: r.cover_image_url,
        date: r.date,
        start_time: hhmm(r.start_time),
        end_time: hhmm(r.end_time),
        timezone: r.timezone,
        venue_name: r.venue_name,
        address: r.address,
        venue_lat: r.venue_lat,
        venue_lng: r.venue_lng,
        dress_code: r.dress_code,
        description: r.description,
        entry_notes: r.entry_notes,
        instagram: r.instagram,
        is_public: r.is_public,
        discoverable: r.discoverable,
        capacity: r.capacity,
        requests_open: r.requests_open,
        plus_one_allowed: r.plus_one_allowed,
        status: r.status,
        is_paid: r.is_paid,
        currency: r.currency,
        fee_mode: r.fee_mode,
        visibility: r.visibility,
        lineup_style: r.lineup_style,
        live_qr: r.live_qr,
        hide_location_until_approved: r.hide_location_until_approved,
        // Short link name (/e/<slug>); null when the host has not set one.
        slug: r.slug ?? null,
        // An admin's fee override for this event; null = the platform default.
        // Read-only here: fromApp never sends them and clients have no grant.
        // Resolve with effectiveFee (src/lib/fees.js), never read them raw.
        fee_percent: r.fee_percent ?? null,
        fee_fixed_minor: r.fee_fixed_minor ?? null,
        business_id: r.business_id,
        host_id: r.host_id,
        host_email: r.host?.email ?? null,
        host_name: r.host?.full_name ?? "",
        host_picture: r.host?.avatar_url ?? "",
        host_is_business: false,
        co_hosts: coHosts,
        co_host_emails: coHosts.filter((c) => c.status === "accepted").map((c) => c.email),
        dj_lineup: djLineup,
      };
    },
    async fromApp(obj, isCreate) {
      const out = {};
      const copy = [
        "title", "date", "timezone", "venue_name", "address", "venue_lat", "venue_lng",
        "dress_code", "description", "entry_notes", "host_notes", "instagram",
        "is_public", "discoverable", "capacity", "requests_open",
        "plus_one_allowed", "status", "is_paid", "currency", "fee_mode",
        "visibility", "business_id", "lineup_style", "live_qr",
        "hide_location_until_approved",
      ];
      for (const k of copy) if (k in obj) out[k] = obj[k];
      // The legacy platform tolerated "" in typed columns; Postgres uuid/numeric/date do not.
      for (const k of ["business_id", "venue_lat", "venue_lng", "capacity", "date"]) {
        if (out[k] === "") out[k] = null;
      }
      // Short link name: updates only (an event is created without one), stored
      // lower case, "" clears it.
      if (!isCreate && "slug" in obj) out.slug = String(obj.slug ?? "").trim().toLowerCase() || null;
      if ("cover_image" in obj) out.cover_image_url = obj.cover_image;
      if ("start_time" in obj) out.start_time = obj.start_time;
      if ("end_time" in obj) out.end_time = obj.end_time || null;
      if (isCreate) out.host_id = (await resolveUserId(obj.host_email)) ?? (await uid());
      return out;
    },
    // co_hosts array updates are synced to the event_co_hosts table.
    async afterWrite(eventId, obj) {
      if ("co_hosts" in obj) {
        const wanted = (obj.co_hosts ?? []).filter((c) => c?.email);
        const { data: existing } = await supabase
          .from("event_co_hosts").select("id, email").eq("event_id", eventId);
        const wantedEmails = new Set(wanted.map((c) => c.email.toLowerCase()));
        const existingByEmail = new Map(
          (existing ?? []).map((c) => [c.email.toLowerCase(), c]),
        );
        const toDelete = (existing ?? []).filter((c) => !wantedEmails.has(c.email.toLowerCase()));
        if (toDelete.length) {
          await supabase.from("event_co_hosts").delete()
            .in("id", toDelete.map((c) => c.id));
        }
        for (const c of wanted) {
          if (!existingByEmail.has(c.email.toLowerCase())) {
            await supabase.from("event_co_hosts").insert({
              event_id: eventId,
              email: c.email.toLowerCase(),
              user_id: await resolveUserId(c.email),
              status: c.status || "pending",
            });
          }
        }
      }
      // DJ lineup: small ordered list, replace-all (clears then re-inserts in
      // array order) so add/remove/reorder/edit all sync in one shot.
      if ("dj_lineup" in obj) {
        const wanted = (obj.dj_lineup ?? []).filter((d) => (d?.name || "").trim());
        await supabase.from("event_dj_lineup").delete().eq("event_id", eventId);
        if (wanted.length) {
          await supabase.from("event_dj_lineup").insert(
            wanted.map((d, i) => ({
              event_id: eventId,
              dj_user_id: d.user_id || null,
              dj_name: d.name.trim(),
              set_time: (d.set_time || "").trim() || null,
              sort_order: i,
            })),
          );
        }
      }
    },
    async filterKey(key, value) {
      if (key === "host_email") return ["host_id", await resolveUserId(value)];
      return [key, value];
    },
    // Host / DJ / co-host display for a PUBLIC published event, readable while
    // logged out (the event-preview page uses it to fill in the people that
    // profiles/event_dj_lineup/event_co_hosts hide from anon). Returns null when
    // the event isn't a public published one.
    async people(eventId) {
      const { data, error } = await supabase.rpc("get_event_people", { p_event_id: eventId });
      if (error) throw error;
      return data || null;
    },
    // Logged-out preview: the anon-granted event columns only, with no
    // profiles / event_co_hosts / event_dj_lineup embeds (anon has no grant on
    // profiles, so those embeds 401). Host / DJ / co-host display is merged in
    // by the caller — from get_event_people for public events, or from the
    // invite RPC (bearer code) for private ones.
    async previewBase(eventId) {
      // Location columns are excluded (grant revoked) and fetched masked below.
      const cols =
        "id, host_id, business_id, title, cover_image_url, date, start_time, end_time, " +
        "timezone, dress_code, description, " +
        "entry_notes, instagram, is_public, discoverable, capacity, requests_open, " +
        "plus_one_allowed, status, is_paid, currency, fee_mode, visibility, lineup_style, " +
        "live_qr, hide_location_until_approved, created_at, updated_at";
      const read = (c) => supabase.from("events").select(c).eq("id", eventId).maybeSingle();
      let { data: ev, error } = await read(`${cols}, slug, fee_percent, fee_fixed_minor`);
      // Same guard as the entity read (see fallbackSelect below).
      if (isMissingColumn(error)) ({ data: ev, error } = await read(cols));
      if (error) throw error;
      if (!ev) return null;
      const base = ENTITIES.Event.toApp({ ...ev, host: null, co_host_rows: [], dj_rows: [] });
      const { data: locs } = await supabase.rpc("get_events_location", { p_event_ids: [eventId] });
      const l = (locs ?? [])[0];
      return l
        ? { ...base, venue_name: l.venue_name, address: l.address, venue_lat: l.venue_lat, venue_lng: l.venue_lng }
        : base;
    },
    // Lists drop events hosted by a blocked user; a lookup by id still returns it.
    hideBlocked: (r, sets, query) => !("id" in query) && sets.ids.has(r.host_id),
    // Managers additionally get invite_code / staff_code / host_notes.
    async enrich(rows) {
      // Business-hosted events show the business's name + picture as the host.
      // business_accounts is owner-only, so read the safe display fields from
      // the business_public view (works for guests and anon too).
      const bizIds = [...new Set(rows.filter((r) => r.business_id).map((r) => r.business_id))];
      if (bizIds.length) {
        const { data: bz } = await supabase
          .from("business_public")
          .select("id, business_name, business_picture_url, meta_pixel_id")
          .in("id", bizIds);
        const m = new Map((bz ?? []).map((b) => [b.id, b]));
        rows = rows.map((r) => {
          const b = r.business_id && m.get(r.business_id);
          return b
            ? {
              ...r, host_name: b.business_name, host_picture: b.business_picture_url || "",
              host_is_business: true,
              // The business's Meta Pixel, loaded on this event's pages (src/lib/metaPixel.js).
              meta_pixel_id: b.meta_pixel_id || null,
            }
            : r;
        });
      }

      // Location isn't granted on the direct read (so a hidden event can't leak
      // it); fetch it masked in one batch call and merge. Returns real values
      // for managers/staff and approved guests, NULL otherwise. Runs for anon
      // too (before the early return below), so public pages still show the
      // location of non-hidden events.
      const locIds = rows.map((r) => r.id).filter(Boolean);
      if (locIds.length) {
        const { data: locs } = await supabase.rpc("get_events_location", { p_event_ids: locIds });
        const lm = new Map((locs ?? []).map((l) => [l.event_id, l]));
        rows = rows.map((r) => {
          const l = lm.get(r.id);
          return l
            ? { ...r, venue_name: l.venue_name, address: l.address, venue_lat: l.venue_lat, venue_lng: l.venue_lng }
            : r;
        });
      }

      const me = await uid();
      if (!me) return rows;
      const { data: myEmailRow } = await supabase
        .from("profiles").select("email").eq("id", me).maybeSingle();
      const myEmail = myEmailRow?.email?.toLowerCase();
      // Businesses I manage (owned or accepted member) — RLS on business_accounts
      // returns exactly those. A manager of an event's business gets full host
      // parity, so treat those events as manageable too.
      const { data: myBiz } = await supabase.from("business_accounts").select("id");
      const myBizIds = new Set((myBiz ?? []).map((b) => b.id));
      return Promise.all(rows.map(async (ev) => {
        const isManager = ev.host_id === me
          || (ev.co_host_emails ?? []).some((e) => e.toLowerCase() === myEmail)
          || (ev.business_id && myBizIds.has(ev.business_id));
        if (!isManager) return { ...ev, can_manage: false };
        const { data, error } = await supabase.rpc("get_event_private", {
          p_event_id: ev.id,
        });
        const priv = (error || !data?.length) ? {} : data[0];
        return { ...ev, ...priv, can_manage: true };
      }));
    },
  },

  GuestlistEntry: {
    table: "guestlist_entries",
    readTable: "guestlist_entries_view",
    select: "*",
    // Spread the whole row: pages consume nearly every column of the view.
    toApp: (r) => ({ ...r, ...base(r) }),
    async fromApp(obj, isCreate) {
      const out = {};
      const copy = [
        "event_id", "guest_email", "guest_name", "guest_phone", "status",
        "source", "plus_one", "plus_one_name", "can_chat", "checked_in_at",
        "checked_out_at", "notes",
      ];
      for (const k of copy) if (k in obj) out[k] = obj[k];
      if (out.guest_email) out.guest_email = String(out.guest_email).toLowerCase();
      if (out.guest_phone) out.guest_phone = await normalizePhone(out.guest_phone);
      if ("checked_in_by" in obj) out.checked_in_by = await uid();
      if (isCreate) {
        out.created_by = await uid();
        if (out.guest_email) out.guest_user_id = await resolveUserId(out.guest_email);
      }
      return out;
    },
  },

  // Door lists: standalone Partiful check-in lists (allow-listed accounts
  // only; enforced by RLS). One field name end-to-end, no legacy mapping.
  DoorList: {
    table: "door_lists",
    select: "id, owner_id, name, source, created_at, updated_at",
    toApp: (r) => ({ ...base(r), owner_id: r.owner_id, name: r.name, source: r.source }),
    fromApp(obj) {
      const out = {};
      if ("name" in obj) out.name = String(obj.name || "").trim();
      if ("source" in obj) out.source = obj.source;
      return out;
    },
  },

  DoorListGuest: {
    table: "door_list_guests",
    select: "id, list_id, name, status, plus_ones, plus_one_of, phone, email, note, checked_in_at, created_at, updated_at",
    toApp: (r) => ({
      ...base(r),
      list_id: r.list_id,
      name: r.name,
      status: r.status,
      plus_ones: r.plus_ones ?? 0,
      plus_one_of: r.plus_one_of,
      phone: r.phone,
      email: r.email,
      note: r.note,
      checked_in_at: r.checked_in_at,
    }),
    fromApp(obj) {
      const out = {};
      for (const k of ["list_id", "name", "status", "note", "plus_one_of"]) if (k in obj) out[k] = obj[k];
      if ("plus_ones" in obj) out.plus_ones = Math.max(0, Math.min(50, Number(obj.plus_ones) || 0));
      // Display-only (never matched against accounts), so keep it as exported.
      if ("phone" in obj) out.phone = obj.phone ? String(obj.phone).trim() : null;
      if ("email" in obj) out.email = obj.email ? String(obj.email).toLowerCase() : null;
      return out;
    },
    // Atomic check-in / undo. Resolves { checked_in_at, already } — already is
    // true when another phone checked this guest in first.
    async setCheckedIn(id, checkedIn) {
      const { data, error } = await supabase.rpc("door_list_set_checkin", {
        p_guest_id: id,
        p_checked_in: !!checkedIn,
      });
      throwOn(error);
      return data;
    },
    // Realtime can't filter DELETE events (they carry only the id), so the
    // list subscription misses removals. This listens for deletes alone and
    // hands back the id; callers ignore ids that aren't on their list.
    subscribeDeletes(cb) {
      const channel = supabase
        .channel(`del-door_list_guests-${Math.random().toString(36).slice(2)}`)
        .on("postgres_changes", { event: "DELETE", schema: "public", table: "door_list_guests" },
          (payload) => { if (payload.old?.id) cb(payload.old.id); })
        .subscribe();
      return () => { supabase.removeChannel(channel); };
    },
  },

  // People the owner invited to help run a door list (read, add, check in).
  DoorListMember: {
    table: "door_list_members",
    select: "id, list_id, email, user_id, opened_at, created_at",
    toApp: (r) => ({ ...base(r), list_id: r.list_id, email: r.email, user_id: r.user_id, opened_at: r.opened_at }),
    fromApp(obj) {
      const out = {};
      if ("list_id" in obj) out.list_id = obj.list_id;
      if ("email" in obj) out.email = String(obj.email || "").trim().toLowerCase();
      return out;
    },
    // Owner-only: adds them and emails a link to the list.
    async invite(listId, email) {
      const { data } = await invokeEdge("inviteDoorListMember", { list_id: listId, email });
      return data;
    },
    // Invitee opened the list: clears it from their notifications.
    async markOpened(listId) {
      const { error } = await supabase.rpc("door_list_mark_opened", { p_list_id: listId });
      throwOn(error);
    },
  },

  EventStaff: {
    table: "event_staff",
    select: "*",
    toApp: (r) => ({
      ...base(r),
      event_id: r.event_id,
      staff_email: r.email,
      staff_phone: r.phone,
      staff_name: r.name,
      role: r.role,
      user_id: r.user_id,
    }),
    async fromApp(obj, isCreate) {
      const out = {};
      if ("event_id" in obj) out.event_id = obj.event_id;
      if ("staff_email" in obj) out.email = obj.staff_email ? String(obj.staff_email).toLowerCase() : null;
      if ("staff_phone" in obj) out.phone = obj.staff_phone ? await normalizePhone(obj.staff_phone) : null;
      if ("staff_name" in obj) out.name = obj.staff_name;
      if ("role" in obj) out.role = obj.role;
      if (isCreate) {
        out.created_by = await uid();
        if (out.email) out.user_id = await resolveUserId(out.email);
      }
      return out;
    },
    async filterKey(key, value) {
      if (key === "staff_email") return ["email", String(value).toLowerCase()];
      if (key === "staff_phone") return ["phone", await normalizePhone(value)];
      return [key, value];
    },
  },

  FriendRequest: {
    table: "friend_requests",
    select: `id, status, sender_id, receiver_id, created_at, updated_at,
      sender:profiles!friend_requests_sender_id_fkey(${PROFILE_JOIN}),
      receiver:profiles!friend_requests_receiver_id_fkey(${PROFILE_JOIN})`,
    toApp: (r) => ({
      ...base(r),
      status: r.status,
      sender_id: r.sender_id,
      receiver_id: r.receiver_id,
      sender_email: r.sender?.email ?? null,
      sender_name: r.sender?.full_name ?? "",
      sender_picture: r.sender?.avatar_url ?? "",
      receiver_email: r.receiver?.email ?? null,
      receiver_name: r.receiver?.full_name ?? "",
      receiver_picture: r.receiver?.avatar_url ?? "",
    }),
    // Hide friendships/requests where the other person deleted their account.
    hideRow: (r) => isDeletedEmail(r.sender_email) || isDeletedEmail(r.receiver_email),
    async fromApp(obj, isCreate) {
      const out = {};
      if ("status" in obj) out.status = obj.status;
      if (isCreate) {
        out.sender_id = (await resolveUserId(obj.sender_email)) ?? (await uid());
        // By id from the shared profile page (/u/:id), which never has the
        // other person's email; by email everywhere else.
        out.receiver_id = obj.receiver_id || await resolveUserId(obj.receiver_email);
        if (!out.receiver_id) throw new Error("User not found");
        out.status = obj.status || "pending";
      }
      return out;
    },
    async filterKey(key, value) {
      if (key === "sender_email") return ["sender_id", await resolveUserId(value)];
      if (key === "receiver_email") return ["receiver_id", await resolveUserId(value)];
      return [key, value];
    },
  },

  EventMessage: {
    table: "event_messages",
    select: `id, event_id, sender_id, text, created_at,
      sender:profiles(${PROFILE_JOIN}), event:events(host_id)`,
    toApp: (r) => ({
      ...base(r),
      event_id: r.event_id,
      sender_id: r.sender_id,
      text: r.text,
      sender_email: r.sender?.email ?? null,
      sender_name: r.sender?.full_name ?? "",
      sender_picture: r.sender?.avatar_url ?? "",
      is_host: r.event?.host_id != null && r.sender_id === r.event.host_id,
    }),
    // Hide chat messages from users who deleted their account.
    hideRow: (r) => isDeletedEmail(r.sender_email),
    hideBlocked: (r, sets) => sets.ids.has(r.sender_id),
    async fromApp(obj, isCreate) {
      const out = {};
      if ("event_id" in obj) out.event_id = obj.event_id;
      if ("text" in obj) out.text = obj.text;
      if (isCreate) out.sender_id = await uid();
      return out;
    },
  },

  TicketTier: {
    table: "ticket_tiers",
    select: "*",
    toApp: (r) => ({
      ...base(r),
      event_id: r.event_id,
      name: r.name,
      description: r.description ?? "",
      price: minorToMajor(r.price_minor),
      quantity: r.quantity,
      sold: r.sold,
      reserved: r.reserved,
      sales_status: r.sales_status,
      sort_order: r.sort_order,
      hide_remaining: r.hide_remaining,
      door_only: r.door_only, // hidden from the public picker; sold only via the scanner
      release_at: r.release_at, // null = on sale now; ISO timestamp = scheduled
      // Release rules (20261222120000): opens when another tier sells out,
      // ends tiers when it opens, stops selling at a time, hidden until open.
      opens_after_tier_id: r.opens_after_tier_id ?? null,
      end_tier_ids: r.end_tier_ids ?? [],
      sales_end_at: r.sales_end_at ?? null,
      hide_until_open: !!r.hide_until_open,
      opened_at: r.opened_at ?? null,
    }),
    // Writes must go through the manageTicketCatalog edge function (RLS blocks
    // direct client writes to tiers).
    async create(obj) {
      const { data } = await invokeEdge("manageTicketCatalog", {
        action: "create_tier",
        event_id: obj.event_id,
        name: obj.name,
        description: obj.description ?? null,
        price: obj.price,
        quantity: obj.quantity,
        sort_order: obj.sort_order ?? 0,
        hide_remaining: obj.hide_remaining ?? false,
        door_only: obj.door_only ?? false,
        release_at: obj.release_at ?? null,
      });
      return ENTITIES.TicketTier.toApp(data.tier);
    },
    async update(id, obj) {
      const { data } = await invokeEdge("manageTicketCatalog", {
        action: "update_tier",
        id,
        hide_remaining: obj.hide_remaining,
        ...("door_only" in obj ? { door_only: obj.door_only } : {}),
        ...("release_at" in obj ? { release_at: obj.release_at } : {}),
        ...("description" in obj ? { description: obj.description } : {}),
      });
      return ENTITIES.TicketTier.toApp(data.tier);
    },
    async delete(id) {
      await invokeEdge("manageTicketCatalog", { action: "delete_tier", id });
      return { ok: true };
    },
    // Door tiers are hidden from the normal tier query (RLS). A buyer on the
    // scanner's door link reveals them with the event's secret token.
    async doorTiers(eventId, token) {
      if (!token) return [];
      const { data, error } = await supabase.rpc("get_door_tiers", {
        p_event_id: eventId,
        p_token: token,
      });
      if (error) throw error;
      return (data ?? []).map(ENTITIES.TicketTier.toApp);
    },
    // Authorized door operators (host / co-host / staff / business manager) get
    // the event's door-sale token to build the scanner QR. Returns null when the
    // event has no door tier, or on any error (caller treats as "no door QR").
    async doorToken(eventId) {
      try {
        const { data, error } = await supabase.rpc("get_door_sale_token", {
          p_event_id: eventId,
        });
        if (error) return null;
        return data ?? null;
      } catch {
        return null;
      }
    },
  },

  PromoCode: {
    table: "promo_codes",
    select: "*",
    toApp: (r) => ({
      ...base(r),
      event_id: r.event_id,
      code: r.code,
      discount_percent: Number(r.discount_percent),
      max_uses: r.max_uses,
      used_count: r.used_count,
      total_discount_given: minorToMajor(r.total_discount_given_minor),
      status: r.status,
    }),
    async fromApp(obj, isCreate) {
      const out = {};
      if ("code" in obj) out.code = String(obj.code).trim().toUpperCase();
      for (const k of ["discount_percent", "max_uses", "status", "event_id"]) {
        if (k in obj) out[k] = obj[k];
      }
      if (isCreate) out.created_by = await uid();
      return out;
    },
  },

  Promoter: {
    table: "promoters",
    select: "*",
    toApp: (r) => ({
      ...base(r),
      event_id: r.event_id,
      name: r.name,
      email: r.email,
      commission_type: r.commission_type,
      commission_value: r.commission_type === "flat"
        ? minorToMajor(r.commission_flat_minor)
        : Number(r.commission_percent ?? 0),
      tracking_code: r.tracking_code,
      // Short link name (/e/<event slug>/<link_name>); null when not set.
      link_name: r.link_name ?? null,
      status: r.status,
      tickets_sold: r.tickets_sold,
      total_sales: minorToMajor(r.total_sales_minor),
      commission_owed: minorToMajor(r.commission_owed_minor),
      commission_paid: minorToMajor(r.commission_paid_minor),
      clicks: r.clicks,
      discount_type: r.discount_type,
      discount_value: r.discount_type === "flat"
        ? minorToMajor(r.discount_flat_minor)
        : Number(r.discount_percent ?? 0),
      discount_max_uses: r.discount_max_uses,
      discount_used_count: r.discount_used_count,
      discount_given: minorToMajor(r.discount_given_minor),
    }),
    async fromApp(obj, isCreate) {
      const out = {};
      for (const k of ["event_id", "name", "email", "status", "tracking_code",
        "commission_type", "discount_type", "discount_max_uses"]) {
        if (k in obj) out[k] = obj[k];
      }
      // A promoter may have no email (the database then allows only a zero
      // commission). Stored lower case; never "" (a blank email is NULL).
      if ("email" in obj) out.email = String(obj.email ?? "").trim().toLowerCase() || null;
      // Short link name: lower case; "" clears it. Left out of an insert when
      // empty, so adding a promoter never depends on the column.
      if ("link_name" in obj) {
        const linkName = String(obj.link_name ?? "").trim().toLowerCase() || null;
        if (linkName || !isCreate) out.link_name = linkName;
      }
      const ctype = obj.commission_type;
      if ("commission_value" in obj) {
        if (ctype === "flat") out.commission_flat_minor = Math.round(Number(obj.commission_value) * 100);
        else out.commission_percent = Number(obj.commission_value);
      }
      const dtype = obj.discount_type;
      if ("discount_value" in obj) {
        if (dtype === "flat") out.discount_flat_minor = Math.round(Number(obj.discount_value) * 100);
        else out.discount_percent = Number(obj.discount_value);
      }
      if (isCreate) {
        out.created_by = await uid();
        if (out.email) out.user_id = await resolveUserId(out.email);
      } else if ("email" in out) {
        // The email changed: link the row to that account (or to none).
        out.user_id = await resolveUserId(out.email);
      }
      return out;
    },
  },

  TicketOrder: {
    table: "ticket_orders",
    select: `*, tier:ticket_tiers(name), promoter:promoters(tracking_code)`,
    toApp: (r) => ({
      ...base(r),
      event_id: r.event_id,
      tier_id: r.tier_id,
      tier_name: r.tier?.name ?? "",
      guest_email: r.guest_email,
      guest_name: r.guest_name,
      promo_code_id: r.promo_code_id,
      quantity: r.quantity,
      unit_price: minorToMajor(r.unit_price_minor),
      discount_amount: minorToMajor(r.discount_minor),
      promoter_discount_amount: minorToMajor(r.promoter_discount_minor),
      paid_amount: minorToMajor(r.paid_minor),
      platform_fee: minorToMajor(r.platform_fee_minor),
      commission_amount: minorToMajor(r.commission_minor),
      host_net: minorToMajor(r.host_net_minor),
      currency: r.currency,
      promoter_id: r.promoter_id,
      promoter_code: r.promoter?.tracking_code ?? null,
      stripe_session_id: r.stripe_session_id,
      guestlist_entry_id: r.guestlist_entry_id,
      status: r.status,
      refunded_at: r.refunded_at,
    }),
  },

  TicketTransfer: {
    table: "ticket_transfers",
    select: `id, guestlist_entry_id, event_id, recipient_email, status,
      accepted_at, cancelled_at, created_at,
      sender:profiles!ticket_transfers_sender_id_fkey(${PROFILE_JOIN}),
      recipient:profiles!ticket_transfers_recipient_id_fkey(${PROFILE_JOIN}),
      event:events(title)`,
    toApp: (r) => ({
      ...base(r),
      guestlist_entry_id: r.guestlist_entry_id,
      event_id: r.event_id,
      event_title: r.event?.title ?? "",
      sender_email: r.sender?.email ?? null,
      sender_name: r.sender?.full_name ?? "",
      recipient_email: r.recipient_email,
      recipient_name: r.recipient?.full_name || r.recipient_email,
      status: r.status,
      accepted_at: r.accepted_at,
      cancelled_at: r.cancelled_at,
    }),
    async fromApp(obj) {
      // Clients may only decline/cancel; creation and acceptance go through
      // the transfer edge functions.
      const out = {};
      if ("status" in obj) out.status = obj.status;
      if ("cancelled_at" in obj) out.cancelled_at = obj.cancelled_at;
      if (obj.status === "cancelled" && !out.cancelled_at) {
        out.cancelled_at = new Date().toISOString();
      }
      return out;
    },
    async filterKey(key, value) {
      if (key === "sender_email") return ["sender_id", await resolveUserId(value)];
      return [key, value];
    },
  },

  BusinessAccount: {
    table: "business_accounts",
    // Explicit columns: meta_capi_token is write-only for clients (column grant).
    select: `id, owner_id, business_email, business_name, business_picture_url,
      stripe_mode, stripe_account_id, stripe_onboarding_status,
      stripe_account_country, stripe_default_currency, description, instagram,
      meta_pixel_id, meta_test_event_code, meta_capi_token_set, created_at, updated_at,
      owner:profiles!business_accounts_owner_id_fkey(email)`,
    toApp: (r) => ({
      ...base(r),
      owner_id: r.owner_id,
      owner_email: r.owner?.email ?? null,
      business_email: r.business_email,
      business_name: r.business_name,
      business_picture: r.business_picture_url,
      description: r.description,
      instagram: r.instagram,
      stripe_mode: r.stripe_mode,
      stripe_account_id: r.stripe_account_id,
      stripe_onboarding_status: r.stripe_onboarding_status,
      // Meta ads tracking (organiser's own pixel). The token never comes back;
      // only whether one is saved.
      meta_pixel_id: r.meta_pixel_id ?? null,
      meta_test_event_code: r.meta_test_event_code ?? null,
      meta_capi_token_set: !!r.meta_capi_token_set,
    }),
    async fromApp(obj, isCreate) {
      const out = {};
      for (const k of ["business_email", "business_name", "stripe_mode", "description", "instagram"]) {
        if (k in obj) out[k] = obj[k];
      }
      if ("business_picture" in obj) out.business_picture_url = obj.business_picture;
      // Empty strings clear the Meta fields (null), so "remove token" works.
      for (const k of ["meta_pixel_id", "meta_capi_token", "meta_test_event_code"]) {
        if (k in obj) out[k] = String(obj[k] ?? "").trim() || null;
      }
      if (isCreate) out.owner_id = (await resolveUserId(obj.owner_email)) ?? (await uid());
      return out;
    },
    async filterKey(key, value) {
      if (key === "owner_email") return ["owner_id", await resolveUserId(value)];
      return [key, value];
    },
  },

  Payout: {
    table: "payouts",
    select: "*",
    toApp: (r) => ({
      ...base(r),
      role: r.role,
      amount: minorToMajor(r.amount_minor),
      currency: r.currency,
      status: r.status,
      stripe_transfer_id: r.stripe_transfer_id,
    }),
  },
};

function base(r) {
  return {
    id: r.id,
    created_date: r.created_at,
    updated_date: r.updated_at,
    created_at: r.created_at,
  };
}

const SORT_FIELD_MAP = { created_date: "created_at", updated_date: "updated_at" };

function applySort(q, sort) {
  if (!sort) return q;
  const desc = sort.startsWith("-");
  const raw = desc ? sort.slice(1) : sort;
  const col = SORT_FIELD_MAP[raw] || raw;
  return q.order(col, { ascending: !desc });
}

// events.slug arrives with the short-links migration and the two fee override
// columns with the per-event-fees migration. Until those are applied the Event
// read falls back to the same column list without them (no slug, and the
// default fee). A new event never has a slug or a fee override, so inserts
// always read back without them.
ENTITIES.Event.fallbackSelect = ENTITIES.Event.select
  .replace(/\bslug,\s*/, "").replace(/\bfee_percent,\s*fee_fixed_minor,\s*/, "");

// ---------------------------------------------------------------------------
// Entity factory
// ---------------------------------------------------------------------------
function makeEntity(name) {
  const def = ENTITIES[name];
  const readTable = def.readTable || def.table;

  async function runFilter(query = {}, sort, limit, skip) {
    // Special case: event lookup by invite code goes through the public RPC
    // (the column itself is never client-readable).
    if (name === "Event" && query.invite_code) {
      const { data, error } = await supabase.rpc("get_event_by_invite", {
        p_invite_code: query.invite_code,
      });
      throwOn(error);
      return data ? [{ ...data }] : [];
    }

    // Resolve the filters once (filterKey may look an id up), then build the
    // query from them; the build runs a second time only for fallbackSelect.
    const filters = [];
    for (const [key, value] of Object.entries(query)) {
      let col = key;
      let val = value;
      if (def.filterKey) [col, val] = await def.filterKey(key, value);
      if ((val === null || val === undefined) && col !== key) return []; // e.g. unknown email resolved to null
      filters.push([col, val]);
    }
    const run = (select) => {
      /** @type {any} */
      let q = supabase.from(readTable).select(select);
      for (const [col, val] of filters) {
        if (val === null || val === undefined) {
          q = q.is(col, null);
        } else if (typeof val === "object" && "$in" in val) {
          q = q.in(col, val.$in);
        } else {
          q = q.eq(col, val);
        }
      }
      q = applySort(q, sort);
      // range and limit together would both constrain the query ambiguously, so
      // apply exactly one: a window [skip, skip+limit) when paging, otherwise a
      // plain cap. (skip defaults the page size to 1000 when no limit is given.)
      if (skip) q = q.range(skip, skip + (limit || 1000) - 1);
      else if (limit) q = q.limit(limit);
      return q;
    };
    let { data, error } = await run(def.select);
    if (def.fallbackSelect && isMissingColumn(error)) ({ data, error } = await run(def.fallbackSelect));
    throwOn(error);
    let rows = (data ?? []).map(def.toApp);
    if (def.hideRow) rows = rows.filter((row) => !def.hideRow(row));
    if (def.hideBlocked && rows.length) {
      const sets = await blockedSets();
      if (sets.ids.size) rows = rows.filter((row) => !def.hideBlocked(row, sets, query));
    }
    if (def.enrich) rows = await def.enrich(rows);
    return rows;
  }

  const entity = {
    filter: runFilter,
    list: (sort, limit, skip) => runFilter({}, sort, limit, skip),
    // Fetch EVERY matching row by paging past Postgres' 1000-row cap
    // (supabase max_rows). A plain filter() silently truncates at 1000 with no
    // error; use this where completeness matters (money totals, the full door
    // list). Pages until a short page, with a hard safety bound. Only safe on
    // entities that don't drop rows post-fetch (no hideRow/hideBlocked) — a
    // dropped row would shorten a page and stop paging early; the callers
    // (TicketOrder, GuestlistEntry) have no such hooks.
    async filterAll(query, sort, pageSize = 1000) {
      const all = [];
      for (let skip = 0; skip <= 200000; skip += pageSize) {
        const rows = await runFilter(query, sort, pageSize, skip);
        all.push(...rows);
        if (rows.length < pageSize) break;
      }
      return all;
    },
    async get(id) {
      const rows = await runFilter({ id });
      return rows[0] ?? null;
    },
    async create(obj) {
      if (def.create) return def.create(obj);
      // Joining a public event auto-approves — a privileged write that goes
      // through its validating RPC instead of a direct (RLS-blocked) insert.
      if (name === "GuestlistEntry" && obj.status === "approved" && obj.source === "invite_link") {
        const { data: entryId, error } = await supabase.rpc("join_public_event", {
          p_event_id: obj.event_id,
        });
        throwOn(error);
        const rows = await runFilter({ id: entryId });
        return rows[0] ?? { id: entryId };
      }
      const row = await def.fromApp(obj, true);
      // Entities that read through a view can't RETURNING their protected
      // base table (select('*') is blocked by column grants) — take the id
      // and re-read via the view.
      if (def.readTable) {
        const { data, error } = await supabase
          .from(def.table).insert(row).select("id").single();
        throwOn(error);
        if (def.afterWrite) await def.afterWrite(data.id, obj);
        const rows = await runFilter({ id: data.id });
        return rows[0] ?? { id: data.id };
      }
      const { data, error } = await supabase
        .from(def.table).insert(row).select(def.fallbackSelect || def.select).single();
      throwOn(error);
      const mapped = def.toApp(data);
      if (def.afterWrite) await def.afterWrite(mapped.id, obj);
      return mapped;
    },
    async bulkCreate(objs) {
      const rows = await Promise.all(objs.map((o) => def.fromApp(o, true)));
      if (def.readTable) {
        const { data, error } = await supabase
          .from(def.table).insert(rows).select("id");
        throwOn(error);
        const ids = (data ?? []).map((r) => r.id);
        return ids.length ? runFilter({ id: { $in: ids } }) : [];
      }
      const { data, error } = await supabase
        .from(def.table).insert(rows).select(def.fallbackSelect || def.select);
      throwOn(error);
      return (data ?? []).map(def.toApp);
    },
    async update(id, patch) {
      const row = await def.fromApp(patch, false);
      if (Object.keys(row).length) {
        const { error } = await supabase.from(def.table).update(row).eq("id", id);
        throwOn(error);
      }
      if (def.afterWrite) await def.afterWrite(id, patch);
      const rows = await runFilter({ id });
      return rows[0] ?? { id };
    },
    async delete(id) {
      if (def.delete) return def.delete(id);
      const { error } = await supabase.from(def.table).delete().eq("id", id);
      throwOn(error);
      return { ok: true };
    },
    // `filter` (optional) scopes the subscription server-side to matching rows,
    // e.g. "event_id=eq.<uuid>" — without it a client wakes on every change to
    // the whole table. Always pass one when the relevant id is known.
    subscribe(cb, filter) {
      const channel = supabase
        .channel(`sub-${def.table}-${Math.random().toString(36).slice(2)}`)
        .on("postgres_changes",
          { event: "*", schema: "public", table: def.table, ...(filter ? { filter } : {}) },
          async (payload) => {
            const type = { INSERT: "create", UPDATE: "update", DELETE: "delete" }[
              payload.eventType
            ];
            let data = payload.new?.id
              ? await this?.get?.(payload.new.id).catch(() => null)
              : null;
            if (!data) {
              const raw = payload.new?.id ? payload.new : payload.old ?? {};
              try {
                data = def.toApp(raw);
              } catch {
                data = raw;
              }
            }
            cb({ type, event: type, data });
          })
        .subscribe();
      return () => supabase.removeChannel(channel);
    },
  };

  // Expose any extra helper methods declared on the entity definition (e.g.
  // TicketTier.doorTiers / doorToken, Event.people) — anything beyond the
  // standard CRUD and the mapping/RLS hooks handled above. Without this they
  // live on the raw def but never reach api.entities.<Name>.
  const RESERVED = new Set([
    "table", "readTable", "select", "fallbackSelect", "toApp", "fromApp", "enrich", "afterWrite",
    "filterKey", "hideRow", "hideBlocked", "create", "update", "delete",
  ]);
  for (const [key, fn] of Object.entries(def)) {
    if (typeof fn === "function" && !RESERVED.has(key) && !(key in entity)) {
      entity[key] = (...args) => fn.apply(def, args);
    }
  }
  return entity;
}

const entities = Object.fromEntries(
  Object.keys(ENTITIES).map((name) => {
    const e = makeEntity(name);
    // rebind subscribe so `this.get` resolves to the entity
    e.subscribe = e.subscribe.bind(e);
    return [name, e];
  }),
);

// ---------------------------------------------------------------------------
// Auth (old surface: me / updateMe / logout / redirectToLogin)
// ---------------------------------------------------------------------------
const PROFILE_COLS =
  "id, email, full_name, phone, instagram, snapchat, location, bio, booking_email, music_link, genres, avatar_url, avatar_look, avatar_prompt_dismissed_at, role, stripe_onboarding_status, stripe_account_country, stripe_default_currency, active_business_id, created_at";

function profileToUser(p) {
  return {
    id: p.id,
    email: p.email,
    full_name: p.full_name,
    phone: p.phone,
    instagram: p.instagram,
    snapchat: p.snapchat,
    location: p.location,
    bio: p.bio,
    booking_email: p.booking_email,
    music_link: p.music_link,
    genres: p.genres,
    profile_picture: p.avatar_url,
    avatar_look: p.avatar_look || "",
    avatar_prompt_dismissed_at: p.avatar_prompt_dismissed_at,
    role: p.role,
    stripe_onboarding_status: p.stripe_onboarding_status,
    stripe_account_country: p.stripe_account_country,
    stripe_default_currency: p.stripe_default_currency,
    active_business_id: p.active_business_id,
    created_date: p.created_at,
  };
}

const auth = {
  async me() {
    const { data } = await supabase.auth.getSession();
    if (!data.session) throw new Error("Not authenticated");
    const { data: profile, error } = await supabase
      .from("profiles").select(PROFILE_COLS)
      .eq("id", data.session.user.id).single();
    throwOn(error);
    return profileToUser(profile);
  },
  // Look up another user's public profile by email. profiles is readable by any
  // signed-in user (profiles_select policy), so this powers instagram/name on
  // the profile modals. Returns null when no such profile exists.
  async getProfile(email) {
    if (!email) return null;
    const { data, error } = await supabase
      .from("profiles").select(PROFILE_COLS)
      .eq("email", String(email).toLowerCase()).maybeSingle();
    throwOn(error);
    return data ? profileToUser(data) : null;
  },
  // Search every account by name or Instagram handle. profiles is readable by
  // any signed-in user (profiles_select policy), so this finds anyone with an
  // account — not just people who've appeared on a guestlist.
  async searchProfiles(query, limit = 20) {
    // Split into whitespace tokens so a multi-word / out-of-order name query
    // still matches (e.g. "jess john" -> "Jessica Johnson"). Each token is
    // sanitized for the PostgREST .or() filter string and must be >= 2 chars;
    // chaining an .or() per token ANDs them, so every token must appear in the
    // name or the instagram handle.
    const tokens = String(query || "")
      .trim()
      .split(/\s+/)
      .map((t) => t.replace(/[,()*%]/g, "").trim())
      .filter((t) => t.length >= 2);
    if (tokens.length === 0) return [];
    let q = supabase.from("profiles").select(PROFILE_COLS).not("email", "like", "%@deleted.doorman");
    for (const tok of tokens) {
      q = q.or(`full_name.ilike.%${tok}%,instagram.ilike.%${tok}%`);
    }
    const { data, error } = await q.limit(limit);
    throwOn(error);
    const sets = await blockedSets();
    return (data ?? []).filter((p) => !sets.ids.has(p.id)).map(profileToUser);
  },
  // Search business accounts by name (via the anon-readable business_public
  // view). Tagged is_business so search UIs can render them distinctly.
  async searchBusinesses(query, limit = 10) {
    const tokens = String(query || "")
      .trim()
      .split(/\s+/)
      .map((t) => t.replace(/[,()*%]/g, "").trim())
      .filter((t) => t.length >= 2);
    if (tokens.length === 0) return [];
    let q = supabase.from("business_public").select("id, business_name, business_picture_url");
    for (const tok of tokens) q = q.or(`business_name.ilike.%${tok}%`);
    const { data, error } = await q.limit(limit);
    throwOn(error);
    return (data ?? []).map((b) => ({
      id: b.id,
      business_name: b.business_name,
      business_picture: b.business_picture_url,
      is_business: true,
    }));
  },
  async updateMe(fields) {
    const id = await uid();
    if (!id) throw new Error("Not authenticated");
    const patch = {};
    for (const k of ["full_name", "phone", "instagram", "snapchat", "location", "bio", "booking_email", "music_link", "genres", "active_business_id", "avatar_prompt_dismissed_at", "avatar_look"]) {
      if (k in fields) patch[k] = fields[k];
    }
    // The initials look ("<colourway>:<style>", checked by the database); "" clears it.
    if ("avatar_look" in patch) patch.avatar_look = String(patch.avatar_look ?? "").trim() || null;
    if (patch.active_business_id === "") patch.active_business_id = null;
    // Location is optional and clearable: store an empty value as null so the
    // DB length check (1..100 chars) doesn't reject a cleared field.
    if ("location" in patch) patch.location = String(patch.location ?? "").trim().slice(0, 100) || null;
    // Performer/DJ fields — all optional and clearable; bio is length-checked (<=300).
    if ("bio" in patch) patch.bio = String(patch.bio ?? "").trim().slice(0, 300) || null;
    for (const k of ["booking_email", "music_link", "genres"]) {
      if (k in patch) patch[k] = String(patch[k] ?? "").trim() || null;
    }
    if (patch.phone) patch.phone = await normalizePhone(patch.phone);
    if ("profile_picture" in fields) patch.avatar_url = fields.profile_picture;
    if (Object.keys(patch).length) {
      const { error } = await supabase.from("profiles").update(patch).eq("id", id);
      throwOn(error);
    }
    return auth.me();
  },
  // Google OAuth. On the web this is a full-page round trip back to
  // `redirectTo`. In the iOS app Google refuses to run inside a WebView, so
  // the consent screen opens in a Safari sheet and Supabase redirects to the
  // app's doorman://auth/callback scheme; useDeepLinks finishes the sign-in
  // with completeOAuthCallback().
  async signInWithGoogle(redirectTo) {
    if (isNative()) {
      const { data, error } = await supabase.auth.signInWithOAuth({
        provider: "google",
        options: { redirectTo: NATIVE_AUTH_CALLBACK, skipBrowserRedirect: true },
      });
      throwOn(error);
      // Resolves when the sheet closes: after the callback deep link closes
      // it, or when the user dismisses it. The login screen re-enables its
      // buttons then; a completed sign-in has already navigated away.
      await new Promise((resolve) => {
        const off = onBrowserFinished(() => { off(); resolve(); });
        openInAppBrowser(data.url).catch((e) => { off(); resolve(); console.error(e); });
      });
      return;
    }
    const { error } = await supabase.auth.signInWithOAuth({
      provider: "google",
      options: { redirectTo: redirectTo || window.location.origin },
    });
    throwOn(error);
  },
  // Second half of the native OAuth flow: swap the one-time PKCE code from
  // the callback URL for a session. Provider errors arrive on the same URL.
  async completeOAuthCallback(url) {
    const params = new URL(url).searchParams;
    if (params.get("error")) {
      throw new Error(
        (params.get("error_description") || "Sign-in failed. Please try again.").replace(/\+/g, " "),
      );
    }
    const code = params.get("code");
    if (!code) throw new Error("Sign-in did not complete. Please try again.");
    const { error } = await supabase.auth.exchangeCodeForSession(code);
    throwOn(error);
  },
  // Native Sign in with Apple (iOS app only). Apple hands back an identity
  // token bound to a nonce; Supabase verifies both. Apple only includes the
  // name on the first authorisation, so store it when we get it — the
  // onboarding gate asks otherwise.
  async signInWithApple() {
    const c = await appleAuthorize();
    const { error } = await supabase.auth.signInWithIdToken({
      provider: "apple",
      token: c.identityToken,
      nonce: c.rawNonce,
    });
    throwOn(error);
    const fullName = `${c.givenName} ${c.familyName}`.trim();
    if (fullName) {
      try {
        const me = await auth.me();
        if (!me?.full_name?.trim()) await auth.updateMe({ full_name: fullName });
      } catch { /* best effort; PhoneSetupGate collects the name otherwise */ }
    }
  },
  async signInWithPassword(email, password) {
    const { error } = await supabase.auth.signInWithPassword({ email, password });
    throwOn(error);
  },
  // Email sign-up. full_name/phone/instagram ride in user metadata so the
  // on_auth_user_created trigger pre-fills the profile (skips those onboarding
  // steps). The avatar can't be set here — there's no session until the user
  // confirms their email — so it's collected on first sign-in by the gate.
  async signUp(email, password, fullName, extra = {}) {
    const phone = extra.phone ? await normalizePhone(extra.phone) : undefined;
    const cleanEmail = String(email).trim().toLowerCase();
    // Ties the password to this browser or app: the confirmation link keeps
    // it only when it is opened here (see lib/signupBinding.js).
    const binding = await createBinding(bindingStorage(), cleanEmail);
    const { data, error } = await supabase.auth.signUp({
      email: cleanEmail,
      password,
      options: {
        data: {
          full_name: fullName,
          phone,
          instagram: extra.instagram || undefined,
          [BINDING_FIELD]: binding || undefined,
        },
        // Return to the page the user signed up from (e.g. an event page with
        // a promoter ?ref=), not the bare homepage. Built on the public site
        // origin: in the iOS app the WebView origin is not a real URL, and a
        // universal link to the site brings the user back into the app.
        emailRedirectTo: appBaseUrl() + window.location.pathname + window.location.search,
      },
    });
    throwOn(error);
    // With confirmations on, a duplicate email still "succeeds" but comes back
    // with no identities — don't tell the user a confirmation email was sent.
    if (data.user && (data.user.identities?.length ?? 0) === 0) {
      throw new Error("An account with this email already exists — sign in instead.");
    }
    return { needsConfirmation: !data.session };
  },
  async resendConfirmation(email) {
    const { error } = await supabase.auth.resend({
      type: "signup",
      email: String(email).trim().toLowerCase(),
    });
    throwOn(error);
  },
  async resetPassword(email) {
    const { error } = await supabase.auth.resetPasswordForEmail(
      String(email).trim().toLowerCase(),
      { redirectTo: `${appBaseUrl()}/reset-password` },
    );
    throwOn(error);
  },
  // Completes an email link (sign-up confirmation, password reset, email
  // change). Auth emails link to /auth/confirm on our own domain carrying the
  // token hash; verifying it here signs the user in, so no email ever has to
  // link to the Supabase domain.
  async verifyEmailToken(tokenHash, type) {
    const { error } = await supabase.auth.verifyOtp({ token_hash: tokenHash, type });
    throwOn(error);
  },
  // Completes a sign-up confirmation link. The database removes the password
  // that was typed at sign-up unless this browser shows the secret it made
  // then, so a link opened anywhere else ends with passwordRequired = true and
  // the page asks for a password. startedHere says whether this browser
  // started a sign-up at all (it only changes the wording of that page).
  async confirmSignup(tokenHash) {
    const store = bindingStorage();
    const binding = await loadBinding(store);
    if (binding) {
      // Best effort: without it the confirmation still works and still is
      // safe; the password is just not kept.
      await supabase.rpc("arm_signup_confirmation", {
        p_token_hash: tokenHash, p_secret: binding.secret,
      }).then(() => {}, () => {});
    }
    const { data, error } = await supabase.auth.verifyOtp({ token_hash: tokenHash, type: "signup" });
    throwOn(error);
    await clearBinding(store);
    const passwordRequired = await auth.passwordRequired();
    const confirmedEmail = String(data?.user?.email || "").toLowerCase();
    return { passwordRequired, startedHere: !!binding && binding.email === confirmedEmail };
  },
  // True when this browser is signed in to the account that asked for the
  // email change behind this link. Anything else (no session, another
  // account, a failed check) is false, and the link is then not verified.
  async emailChangeIsMine(tokenHash) {
    const { data } = await supabase.auth.getSession();
    if (!data.session) return false;
    const { data: mine, error } = await supabase.rpc("email_change_is_mine", { p_token_hash: tokenHash });
    return !error && mine === true;
  },
  // True while the signed-in account has no password of its own choosing:
  // its email was confirmed away from where the sign-up started. Accounts
  // that signed in with Google or Apple are never asked.
  async passwordRequired() {
    const { data } = await supabase.auth.getSession();
    const user = data.session?.user;
    if (!user) return false;
    const providers = user.app_metadata?.providers || [];
    if (providers.some((p) => p !== "email")) return false;
    const { data: required, error } = await supabase.rpc("signup_password_required");
    if (error) return false;
    return required === true;
  },
  async updatePassword(newPassword) {
    const { error } = await supabase.auth.updateUser({ password: newPassword });
    throwOn(error);
  },
  async logout() {
    // Stop this phone's pushes for the account first: the delete needs the
    // session that signOut is about to drop.
    await push.unregisterCurrent();
    // An admin who signs out while acting as another user must not leave the
    // "acting as" state behind: the next sign-in in this app session would
    // show the banner, and push registration is skipped while it is set.
    try { sessionStorage.removeItem("dm_impersonation"); } catch { /* storage unavailable */ }
    await supabase.auth.signOut();
    window.location.assign("/");
  },
  // Deletes the account server-side (a client can't remove an auth user): the
  // deleteAccount edge function frees the email, blocks sign-in and scrubs
  // personal data. Then sign out.
  async deleteAccount() {
    await invokeEdge("deleteAccount", {});
    await auth.logout();
  },
  async isAuthenticated() {
    const { data } = await supabase.auth.getSession();
    return !!data.session;
  },
  redirectToLogin(nextUrl) {
    try {
      sessionStorage.setItem("login_next", nextUrl || window.location.href);
    } catch { /* storage unavailable */ }
    // No /login route exists — the app root renders the Login screen when
    // there is no session. The Login screen returns to login_next on success.
    window.location.assign("/");
  },
};

// ---------------------------------------------------------------------------
// Functions: dashboard reads route to SQL RPCs, the rest to edge functions.
// Returns { data }-shaped results (legacy calling convention).
// ---------------------------------------------------------------------------
async function rpc(fn, args) {
  const { data, error } = await supabase.rpc(fn, args);
  throwOn(error);
  return { data };
}

async function invokeEdge(name, body) {
  const { data, error } = await supabase.functions.invoke(name, { body: body ?? {} });
  if (error) {
    // FunctionsHttpError carries the response; surface the server's message.
    let message = error.message;
    try {
      const ctx = await error.context?.json?.();
      if (ctx?.error) message = ctx.error;
    } catch { /* no body */ }
    throw new Error(message);
  }
  return { data };
}

const functions = {
  async invoke(name, body = {}) {
    switch (name) {
      case "getHomeDashboard": {
        const res = await rpc("get_home_dashboard");
        const d = res.data;
        const live = (list) => (Array.isArray(list) ? list.filter((f) => !isDeletedEmail(f?.email)) : list);
        if (d) d.friendsGoing = live(d.friendsGoing);
        if (d?.suggested) d.suggested.friendsGoing = live(d.suggested.friendsGoing);
        return res;
      }
      case "getGuestDashboard":
        return rpc("get_guest_dashboard");
      // Discover and Activity: upcoming nights with friends and people you may
      // know going, and the cheapest ticket on sale. Blocks are applied in SQL.
      case "getDiscoverFeed":
        return rpc("get_discover_feed");
      case "getNotifications":
        return rpc("get_notifications");
      case "getEventAttendees": {
        // The block list (cached after the first call) loads alongside.
        const [res, sets] = await Promise.all([rpc("get_event_attendees", {
          p_event_id: body.event_id,
          p_offset: body.offset ?? 0,
          p_limit: body.limit ?? 50,
        }), blockedSets()]);
        if (Array.isArray(res.data?.attendees)) {
          res.data.attendees = res.data.attendees.filter((a) => !isBlockedEmail(sets, a?.email));
        }
        // No ticket: up to 3 people going, the most relevant first (SQL).
        if (Array.isArray(res.data?.preview)) {
          res.data.preview = res.data.preview.filter((a) => !isBlockedEmail(sets, a?.email));
        }
        return res;
      }
      // People you may know, each with a reason (mutual / going / night /
      // city). `reason` keeps only people with that signal.
      case "getFriendSuggestions": {
        // The block list (cached after the first call) loads alongside.
        const [res, sets] = await Promise.all([rpc("get_friend_suggestions", {
          p_offset: body.offset ?? 0,
          p_limit: body.limit ?? 20,
          p_reason: body.reason ?? null,
        }), blockedSets()]);
        if (Array.isArray(res.data?.items)) {
          res.data.items = res.data.items.filter((u) => !isBlockedEmail(sets, u?.email));
        }
        return res;
      }
      case "getActivityFeed": {
        // The block list (cached after the first call) loads alongside.
        const [res, sets] = await Promise.all([rpc("get_activity_feed", {
          p_offset: body.offset ?? 0,
          p_limit: body.limit ?? 20,
        }), blockedSets()]);
        // Drop blocked people from each item, and items left with no one.
        if (sets.emails.size && Array.isArray(res.data?.items)) {
          res.data.items = res.data.items
            .map((it) => (Array.isArray(it?.actors)
              ? { ...it, actors: it.actors.filter((a) => !isBlockedEmail(sets, a?.email)) }
              : it))
            .filter((it) => !Array.isArray(it?.actors) || it.actors.length > 0);
        }
        return res;
      }
      case "resolvePromoterRef": {
        const res = await rpc("resolve_promoter_ref", {
          p_event_id: body.event_id,
          p_code: body.code,
          p_count_click: !!body.count_click,
        });
        // Old shape had a single discount_value keyed by discount_type.
        const p = res.data?.promoter;
        if (p) {
          res.data.promoter = {
            ...p,
            discount_value: p.discount_type === "flat"
              ? minorToMajor(p.discount_flat_minor)
              : Number(p.discount_percent ?? 0),
          };
        }
        return res;
      }
      case "myQrPayload":
        return rpc("my_qr_payload", { p_entry_id: body.entry_id });
      case "registerStaffByCode":
        return rpc("register_staff_by_code", { p_code: body.code });
      case "getProfiles": {
        const emails = (body.emails ?? []).map((e) => String(e).toLowerCase());
        if (!emails.length) return { data: { profiles: {} } };
        // In pages of 100, so a long guestlist never makes a URL too long.
        const profiles = {};
        for (let i = 0; i < emails.length; i += 100) {
          const { data, error } = await supabase
            .from("profiles").select("email, full_name, avatar_url, avatar_look")
            .in("email", emails.slice(i, i + 100));
          throwOn(error);
          for (const p of data ?? []) {
            profiles[p.email.toLowerCase()] = {
              name: p.full_name || "",
              picture: p.avatar_url || "",
              avatar_look: p.avatar_look || "",
            };
          }
        }
        return { data: { profiles } };
      }
      default:
        return invokeEdge(name, body);
    }
  },
};

// ---------------------------------------------------------------------------
// File upload (old surface: integrations.Core.UploadFile({ file }))
// ---------------------------------------------------------------------------
async function resizeImage(file, maxDim = 1600) {
  if (!file.type?.startsWith("image/")) return file;
  try {
    const bitmap = await createImageBitmap(file);
    if (Math.max(bitmap.width, bitmap.height) <= maxDim) return file;
    const scale = maxDim / Math.max(bitmap.width, bitmap.height);
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((res) => canvas.toBlob(res, "image/jpeg", 0.88));
    return blob ?? file;
  } catch {
    return file;
  }
}

const integrations = {
  Core: {
    async UploadFile({ file }) {
      const id = await uid();
      if (!id) throw new Error("Not authenticated");
      const resized = await resizeImage(file);
      const ext = resized.type === "image/png" ? "png" : "jpg";
      const path = `${id}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
      const { error } = await supabase.storage.from("avatars").upload(path, resized, {
        contentType: resized.type || "image/jpeg",
        upsert: false,
        // Every upload gets a new name and is never changed, so phones and
        // browsers can keep it for a year instead of asking again every hour.
        cacheControl: "31536000",
      });
      throwOn(error);
      const { data } = supabase.storage.from("avatars").getPublicUrl(path);
      return { file_url: data.publicUrl };
    },
  },
};

// ---------------------------------------------------------------------------
// Admin surface. Reads use the already-client-readable profiles/events tables
// and the admin-gated audit log + metrics RPC; every mutation goes through a
// service-role edge function that re-checks the admin role server-side.
// ---------------------------------------------------------------------------
const admin = {
  // Admin > Live (src/components/admin/AdminLive.jsx), through the adminLive
  // edge function: admins only, read-only.
  live: {
    async events(query = "") {
      const { data } = await invokeEdge("adminLive", { action: "events", query });
      return data?.events ?? [];
    },
    async snapshot(eventId) {
      const { data } = await invokeEdge("adminLive", { action: "snapshot", event_id: eventId });
      return data;
    },
  },
  async metrics() {
    const { data } = await rpc("admin_dashboard_metrics");
    return data;
  },
  // What we keep per event from paid orders (admin_event_fees, admins only):
  // platform fees minus Stripe's fees. eventIds: those events; none: the
  // events that kept the most. One row per event and currency: { event_id,
  // title, date, status, currency, paid_orders, tickets, gmv_minor,
  // fees_minor, stripe_fee_minor, kept_minor, stripe_estimated,
  // stripe_pending }. Stripe's fee is the real one where Stripe has it, else
  // estimated at 1.5% + 20p (stripe_estimated counts those orders).
  async eventFees({ eventIds = null, limit = 10 } = {}) {
    const { data } = await rpc("admin_event_fees", { p_event_ids: eventIds, p_limit: limit });
    return data ?? [];
  },
  // Fetch Stripe's fee for paid orders that do not have it yet, a batch per
  // call (adminEvents). before: the previous call's next_before, for older
  // orders. Returns { updated, unknown, next_before }.
  async syncStripeFees({ before = null } = {}) {
    const { data } = await invokeEdge("adminEvents", { action: "sync_stripe_fees", ...(before ? { before } : {}) });
    return data;
  },
  async listUsers({ search } = {}) {
    let q = supabase
      .from("profiles")
      .select("id, email, full_name, phone, instagram, avatar_url, role, banned_at, created_at")
      .order("created_at", { ascending: false })
      .limit(100);
    if (search) q = q.or(`email.ilike.%${search}%,full_name.ilike.%${search}%`);
    const { data, error } = await q;
    throwOn(error);
    return (data ?? []).map((p) => ({ ...profileToUser(p), banned_at: p.banned_at }));
  },
  setRole(userId, role) {
    return invokeEdge("adminUsers", { action: "set_role", user_id: userId, role });
  },
  updateUser(userId, fields) {
    return invokeEdge("adminUsers", { action: "update_profile", user_id: userId, ...fields });
  },
  banUser(userId) {
    return invokeEdge("adminUsers", { action: "ban", user_id: userId });
  },
  unbanUser(userId) {
    return invokeEdge("adminUsers", { action: "unban", user_id: userId });
  },
  // Super-admin only. Returns { email, token_hash } to mint a session as the
  // target user (see src/lib/impersonation.js).
  async impersonate(userId) {
    const { data } = await invokeEdge("adminUsers", { action: "impersonate", user_id: userId });
    return data;
  },
  async listEvents({ search } = {}) {
    const cols = "id, title, date, status, host_id, business_id, is_paid, currency, fee_mode, created_at";
    const run = (select) => {
      let q = supabase.from("events").select(select)
        .order("created_at", { ascending: false })
        .limit(100);
      if (search) q = q.ilike("title", `%${search}%`);
      return q;
    };
    let { data, error } = await run(`${cols}, fee_percent, fee_fixed_minor`);
    // Web app live before the per-event-fees migration: list without the fee.
    if (isMissingColumn(error)) ({ data, error } = await run(cols));
    throwOn(error);
    return data ?? [];
  },
  // Platform fee. Writes go through adminEvents (service role + admin check);
  // no client has a grant on these columns. percent is a percentage number
  // (2.4 = 2.4%), fixed parts are integer minor units. null on an event's part
  // puts that part back on the default.
  setDefaultFee({ percent, fixedMinor }) {
    return invokeEdge("adminEvents", {
      action: "set_default_fee", fee_percent: percent, fee_fixed_minor: fixedMinor,
    });
  },
  async setEventFee(eventId, { percent, fixedMinor }) {
    const { data } = await invokeEdge("adminEvents", {
      action: "set_fee", event_id: eventId, fee_percent: percent, fee_fixed_minor: fixedMinor,
    });
    return data;
  },
  // Every event with its own fee, with tickets_sold.
  async listCustomFeeEvents() {
    const { data } = await invokeEdge("adminEvents", { action: "list_custom_fees" });
    return data?.events ?? [];
  },
  updateEventStatus(eventId, action) {
    return invokeEdge("adminEvents", { action, event_id: eventId });
  },
  deleteEvent(eventId) {
    return invokeEdge("adminEvents", { action: "delete", event_id: eventId });
  },
  deleteMessage(messageId) {
    return invokeEdge("adminEvents", { action: "delete_message", message_id: messageId });
  },
  async listReports({ status = "open" } = {}) {
    let q = supabase
      .from("content_reports")
      .select(`id, target_type, event_id, message_id, reported_user_id, message_text, reason,
        details, status, created_at, resolved_at,
        reporter:profiles!content_reports_reporter_id_fkey(${PROFILE_JOIN}),
        reported:profiles!content_reports_reported_user_id_fkey(${PROFILE_JOIN}),
        event:events(title)`)
      .order("created_at", { ascending: false })
      .limit(100);
    if (status) q = q.eq("status", status);
    const { data, error } = await q;
    throwOn(error);
    return data ?? [];
  },
  async setReportStatus(reportId, status) {
    const { error } = await supabase
      .from("content_reports")
      .update({ status, resolved_at: status === "open" ? null : new Date().toISOString(), resolved_by: status === "open" ? null : await uid() })
      .eq("id", reportId);
    throwOn(error);
  },
  async listAuditLog() {
    const { data, error } = await supabase
      .from("admin_audit_log")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(200);
    throwOn(error);
    return data ?? [];
  },
};

// ---------------------------------------------------------------------------
// Business accounts: public profile read + co-manager membership.
// ---------------------------------------------------------------------------
const businesses = {
  // Public display fields (name, picture, description, instagram) — readable by
  // anyone via the business_public view (the base table is manager-only).
  // A business's published, public events for its /b/:id page. Plain columns
  // anon can read, so the page also works signed out (shared links).
  async publicEvents(businessId) {
    if (!businessId) return [];
    const { data, error } = await supabase
      .from("events")
      .select("id, title, cover_image_url, date, start_time, status, is_public")
      .eq("business_id", businessId).eq("status", "published").eq("is_public", true)
      .order("date", { ascending: true });
    throwOn(error);
    return (data ?? []).map((e) => ({
      id: e.id, title: e.title, cover_image: e.cover_image_url, date: e.date,
      start_time: e.start_time ? String(e.start_time).slice(0, 5) : null,
      status: e.status, is_public: e.is_public,
    }));
  },
  async getPublic(id) {
    if (!id) return null;
    const { data, error } = await supabase
      .from("business_public")
      .select("id, business_name, business_picture_url, description, instagram")
      .eq("id", id).maybeSingle();
    throwOn(error);
    return data ? {
      id: data.id,
      business_name: data.business_name,
      business_picture: data.business_picture_url,
      description: data.description,
      instagram: data.instagram,
    } : null;
  },
  // Businesses the current user owns OR is an accepted member of. Owned come via
  // owner_email; member businesses via accepted business_members rows (now
  // readable through the manager SELECT policy). De-duped by id.
  async mine(email) {
    const me = await uid();
    if (!me) return [];
    const owned = email
      ? await entities.BusinessAccount.filter({ owner_email: email })
      : [];
    const { data: rows, error } = await supabase
      .from("business_members")
      .select("business_id")
      .eq("user_id", me).eq("status", "accepted");
    throwOn(error);
    const memberIds = (rows ?? []).map((r) => r.business_id)
      .filter((id) => !owned.some((b) => b.id === id));
    const memberBiz = memberIds.length
      ? await entities.BusinessAccount.filter({ id: { $in: memberIds } })
      : [];
    return [...owned, ...memberBiz];
  },
  async listMembers(businessId) {
    const { data, error } = await supabase
      .from("business_members")
      .select("id, email, user_id, status, created_at")
      .eq("business_id", businessId)
      .order("created_at", { ascending: true });
    throwOn(error);
    return data ?? [];
  },
  // Owner-only. The edge function creates/refreshes the pending row and emails
  // the invitee a link to /business/:id/invite. No account is needed yet: the
  // signup trigger links the row by email when they register.
  async inviteMember(businessId, email) {
    const clean = String(email || "").trim().toLowerCase();
    if (!clean) throw new Error("Enter an email address.");
    const { data } = await invokeEdge("inviteBusinessMember", { business_id: businessId, email: clean });
    if (data?.error) throw new Error(data.error);
    return data;
  },
  // The current user's own invite row for a business (any status), or null.
  // Matched by user id or email so it works before the row is back-linked.
  async myInvite(businessId) {
    const me = await uid();
    if (!me || !businessId) return null;
    const { data: sess } = await supabase.auth.getSession();
    const email = String(sess.session?.user?.email || "").toLowerCase();
    let q = supabase
      .from("business_members")
      .select("id, business_id, email, user_id, status, created_at")
      .eq("business_id", businessId);
    q = email ? q.or(`user_id.eq.${me},email.eq.${email}`) : q.eq("user_id", me);
    const { data, error } = await q.limit(1).maybeSingle();
    throwOn(error);
    return data ?? null;
  },
  async removeMember(id) {
    const { error } = await supabase.from("business_members").delete().eq("id", id);
    throwOn(error);
    return { ok: true };
  },
  async acceptInvite(businessId, action) {
    return invokeEdge("acceptBusinessMember", { business_id: businessId, action });
  },
};

// ---------------------------------------------------------------------------
// Push devices (iOS app). Registration goes through the register_push_device
// RPC because a token must move to whoever is signed in on the phone now,
// which RLS cannot express; removal is a plain delete of the caller's own row.
// ---------------------------------------------------------------------------
const push = {
  async register(token, platform = "ios", appVersion = null) {
    const { error } = await supabase.rpc("register_push_device", {
      p_token: token, p_platform: platform, p_app_version: appVersion,
    });
    throwOn(error);
    setStoredPushToken(token);
  },
  async unregister(token) {
    const { error } = await supabase.from("push_devices").delete().eq("token", token);
    throwOn(error);
    clearStoredPushToken();
  },
  // Best effort, used by logout: never throws.
  async unregisterCurrent() {
    const token = getStoredPushToken();
    if (!token) return;
    try {
      await push.unregister(token);
    } catch (e) {
      console.warn("push unregister failed", e);
      clearStoredPushToken();
    }
  },
};

// ---------------------------------------------------------------------------
// DJ profiles: a performer-centric view of any profile — their bio/links plus
// the public events they're in the lineup for (upcoming + past = a résumé).
// ---------------------------------------------------------------------------
// Shareable profile (/u/<id>): name, photo, socials and the three counts,
// through get_public_profile, which also works with no session. Null when the
// profile can't be shown (unknown, nameless, deleted, banned or blocked).
const profiles = {
  async getPublic(id) {
    if (!id) return null;
    const { data, error } = await supabase.rpc("get_public_profile", { p_id: id });
    throwOn(error);
    if (!data) return null;
    return {
      id: data.id,
      full_name: data.name,
      profile_picture: data.avatar_url,
      avatar_look: data.avatar_look || "",
      instagram: data.instagram,
      snapchat: data.snapchat,
      location: data.location,
      created_date: data.joined,
      stats: {
        nights_out: Number(data.nights_out) || 0,
        friends: Number(data.friends) || 0,
        hosted: Number(data.hosted) || 0,
      },
    };
  },
};

const djs = {
  async getProfile(id) {
    if (!id) return null;
    const { data: p, error } = await supabase
      .from("profiles").select(PROFILE_COLS).eq("id", id).maybeSingle();
    throwOn(error);
    if (!p) return null;
    const profile = profileToUser(p);

    const { data: rows } = await supabase
      .from("event_dj_lineup")
      .select("set_time, event:events(id, title, cover_image_url, date, is_public, status)")
      .eq("dj_user_id", id);
    // Only public, published events belong on a public résumé — never leak a
    // private event a DJ happened to play.
    const published = (rows ?? [])
      .map((r) => /** @type {any} */ (r.event))
      .filter((e) => e && e.is_public && e.status === "published");
    // The location columns are not readable directly; this returns them masked.
    const { data: locs } = published.length
      ? await supabase.rpc("get_events_location", { p_event_ids: published.map((e) => e.id) })
      : { data: [] };
    const venueById = new Map((locs ?? []).map((l) => [l.event_id, l.venue_name]));
    const events = published.map((e) => ({
      id: e.id, title: e.title, cover_image: e.cover_image_url,
      date: e.date, venue_name: venueById.get(e.id) ?? null, status: e.status,
    }));
    const todayStr = new Date().toISOString().slice(0, 10);
    const upcoming = events.filter((e) => e.date >= todayStr).sort((a, b) => a.date.localeCompare(b.date));
    const past = events.filter((e) => e.date < todayStr).sort((a, b) => b.date.localeCompare(a.date));
    return { profile, upcoming, past, setsPlayed: past.length };
  },
};

// ---------------------------------------------------------------------------
// Safety: report content and block users (App Store Guideline 1.2).
// ---------------------------------------------------------------------------
const safety = {
  // target: { type: "event" | "message" | "user", event_id?, message_id?, user_id? }
  report(target, reason, details = "") {
    const { type, ...ids } = target;
    return invokeEdge("reportContent", { target_type: type, ...ids, reason, details });
  },
  async listBlocked() {
    const me = await uid();
    if (!me) return [];
    const { data, error } = await supabase
      .from("user_blocks")
      .select(`blocked_id, created_at, blocked:profiles!user_blocks_blocked_id_fkey(${PROFILE_JOIN})`)
      .eq("blocker_id", me)
      .order("created_at", { ascending: false });
    throwOn(error);
    return (data ?? []).map((b) => ({
      id: b.blocked_id,
      email: b.blocked?.email ?? null,
      full_name: b.blocked?.full_name ?? "",
      picture: b.blocked?.avatar_url ?? "",
      blocked_at: b.created_at,
    }));
  },
  async blockedIds() {
    return new Set((await blockedSets()).ids);
  },
  async isBlocked(userId) {
    return !!userId && (await blockedSets()).ids.has(userId);
  },
  // Blocking also ends any friendship or pending request between the two.
  async block(userId) {
    const me = await uid();
    if (!me || !userId || userId === me) throw new Error("Cannot block this user");
    const { error } = await supabase
      .from("user_blocks").upsert({ blocker_id: me, blocked_id: userId }, { onConflict: "blocker_id,blocked_id", ignoreDuplicates: true });
    throwOn(error);
    await supabase.from("friend_requests").delete()
      .or(`and(sender_id.eq.${me},receiver_id.eq.${userId}),and(sender_id.eq.${userId},receiver_id.eq.${me})`);
    blockedCache = null;
  },
  async unblock(userId) {
    const me = await uid();
    const { error } = await supabase
      .from("user_blocks").delete().eq("blocker_id", me).eq("blocked_id", userId);
    throwOn(error);
    blockedCache = null;
  },
};

// ---------------------------------------------------------------------------
// Social: hide someone from "People you may know" for good. The row is the
// caller's own (RLS); hiding someone twice is not an error.
// ---------------------------------------------------------------------------
const social = {
  async hideSuggestion(userId) {
    if (!userId) throw new Error("Missing user");
    const { error } = await supabase
      .from("friend_suggestion_dismissals")
      .upsert({ dismissed_id: userId }, { onConflict: "user_id,dismissed_id", ignoreDuplicates: true });
    throwOn(error);
  },
  async unhideSuggestion(userId) {
    const { error } = await supabase
      .from("friend_suggestion_dismissals").delete().eq("dismissed_id", userId);
    throwOn(error);
  },
};

// ---------------------------------------------------------------------------
// App-wide settings readable with no session. One row; changed in SQL only.
// ---------------------------------------------------------------------------
// Short links (/e/<slug> and /e/<slug>/<promoter link name>). Public: works
// signed out. Resolves to { event_id, tracking_code } (tracking_code is null
// unless the name is an active promoter of that event), or null when the slug
// is unknown. Throws on a network or server error so the page can offer a retry.
const shortLinks = {
  async resolve(slug, name) {
    const { data, error } = await supabase.rpc("resolve_short_link", {
      p_slug: String(slug ?? ""),
      p_name: name ? String(name) : null,
    });
    throwOn(error);
    const row = Array.isArray(data) ? data[0] : data;
    return row?.event_id
      ? { event_id: row.event_id, tracking_code: row.tracking_code || null }
      : null;
  },
};

// ---------------------------------------------------------------------------
// Guestlist links (/g/<token>): people ask for a place, the host decides.
// list/create/update/approve are for the event's managers (RLS). get,
// checkPassword work signed out, request needs an account; see migration
// 20261225120000 for the states they answer with.
// ---------------------------------------------------------------------------
const GUESTLIST_LINK_COLS = "id, event_id, label, token, password, max_people, closes_at, turned_off_at, created_at";
const guestlistLinks = {
  async list(eventId) {
    const { data, error } = await supabase.from("event_guestlist_links")
      .select(GUESTLIST_LINK_COLS).eq("event_id", eventId).order("created_at", { ascending: true });
    throwOn(error);
    return data ?? [];
  },
  async create(eventId, { label, password, max_people, closes_at }) {
    const { data, error } = await supabase.from("event_guestlist_links")
      .insert({ event_id: eventId, label, password, max_people, closes_at }).select(GUESTLIST_LINK_COLS).single();
    throwOn(error);
    return data;
  },
  async update(id, patch) {
    const { data, error } = await supabase.from("event_guestlist_links")
      .update(patch).eq("id", id).select(GUESTLIST_LINK_COLS).single();
    throwOn(error);
    return data;
  },
  // Accept many requests at once. Only rows that are still requests change, so
  // one that was removed meanwhile on another phone stays removed. Returns the
  // ids that were accepted.
  async approve(ids) {
    const done = [];
    for (let i = 0; i < ids.length; i += 100) {
      const { data, error } = await supabase.from("guestlist_entries")
        .update({ status: "approved" }).in("id", ids.slice(i, i + 100)).eq("status", "requested").select("id");
      throwOn(error);
      done.push(...(data ?? []).map((r) => r.id));
    }
    return done;
  },
  async get(token) {
    const { data, error } = await supabase.rpc("get_guestlist_link", { p_token: String(token || "") });
    throwOn(error);
    return data;
  },
  async checkPassword(token, password) {
    const { data, error } = await supabase.rpc("check_guestlist_password", { p_token: String(token || ""), p_password: password });
    throwOn(error);
    return data;
  },
  async request(token, { password = null, plus_one = false, plus_one_name = null } = {}) {
    const { data, error } = await supabase.rpc("request_guestlist_spot", {
      p_token: String(token || ""), p_password: password, p_plus_one: plus_one, p_plus_one_name: plus_one_name,
    });
    throwOn(error);
    return data;
  },
};

const appConfig = {
  async iosMinVersion() {
    const { data, error } = await supabase.from("app_config").select("ios_min_version").maybeSingle();
    throwOn(error);
    return data?.ios_min_version ?? null;
  },
  // The default platform fee: { percent, fixedMinor: { gbp, eur, usd, aed } },
  // percent as a percentage number (2.4 = 2.4%). Public read. Returns null
  // when the database does not have the fee columns yet (web app live before
  // the migration); callers then use FALLBACK_FEE_DEFAULTS from lib/fees.js.
  async feeDefaults() {
    const { data, error } = await supabase.from("app_config")
      .select("fee_percent, fee_fixed_gbp_minor, fee_fixed_eur_minor, fee_fixed_usd_minor, fee_fixed_aed_minor")
      .maybeSingle();
    if (isMissingColumn(error)) return null;
    throwOn(error);
    if (!data) return null;
    return {
      percent: Number(data.fee_percent),
      fixedMinor: {
        gbp: Number(data.fee_fixed_gbp_minor),
        eur: Number(data.fee_fixed_eur_minor),
        usd: Number(data.fee_fixed_usd_minor),
        aed: Number(data.fee_fixed_aed_minor),
      },
    };
  },
};

// ---------------------------------------------------------------------------
// Apple Wallet pass for one of the caller's own tickets. walletPass answers
// with the signed .pkpass bytes, not JSON, and supabase.functions.invoke
// decodes unknown content types as text, which corrupts binary. So this calls
// the function URL directly with the session token.
// ---------------------------------------------------------------------------
const wallet = {
  // Returns a Blob of type application/vnd.apple.pkpass. Throws with the
  // server's message (live-pass event, inactive ticket, not set up yet).
  async pass(entryId) {
    const { data } = await supabase.auth.getSession();
    const token = data?.session?.access_token;
    if (!token) throw new Error("Sign in to add this ticket to Apple Wallet.");
    const res = await fetch(`${SUPABASE_URL}/functions/v1/walletPass`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        apikey: SUPABASE_ANON_KEY,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ entry_id: entryId }),
    });
    if (!res.ok) {
      let message = `Could not create the Wallet pass (${res.status}).`;
      try {
        const body = await res.json();
        if (body?.error) message = body.error;
      } catch { /* not JSON */ }
      throw new Error(message);
    }
    const buf = await res.arrayBuffer();
    return new Blob([buf], { type: "application/vnd.apple.pkpass" });
  },

  // Web: a short-lived signed HTTPS link that answers with the .pkpass. iOS
  // Safari opens the "Add to Apple Wallet" sheet only for a real navigation to
  // such a URL, not for a blob: URL. The link holds no session token.
  async passLink(entryId) {
    const { data } = await supabase.auth.getSession();
    const token = data?.session?.access_token;
    if (!token) throw new Error("Sign in to add this ticket to Apple Wallet.");
    const res = await fetch(`${SUPABASE_URL}/functions/v1/walletPass`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        apikey: SUPABASE_ANON_KEY,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ entry_id: entryId, mode: "link" }),
    });
    let body = null;
    try { body = await res.json(); } catch { /* not JSON */ }
    if (!res.ok || !body?.query) {
      throw new Error(body?.error || `Could not create the Wallet pass (${res.status}).`);
    }
    // Built from our own Supabase URL: the server's SUPABASE_URL can be an
    // internal host name (local stack).
    return `${SUPABASE_URL}/functions/v1/walletPass?${body.query}`;
  },
};

// ---------------------------------------------------------------------------
// Door scanner links: a link that opens the door scanner for one event with no
// account (edge functions doorLinks and validateQR). list/create/revoke are
// for the event's managers. info works signed out: the token is the
// permission. Scanning with a link is doorScan.send, below.
// ---------------------------------------------------------------------------
const doorLinks = {
  async list(eventId) {
    const { data } = await invokeEdge("doorLinks", { action: "list", event_id: eventId });
    return data.links || [];
  },
  async create(eventId, label) {
    const { data } = await invokeEdge("doorLinks", { action: "create", event_id: eventId, label });
    return data.link;
  },
  async revoke(id) {
    const { data } = await invokeEdge("doorLinks", { action: "revoke", id });
    return data.link;
  },
  // { state: 'ok', event_title, label, … } or { state, error } for a link that
  // is off; { rate_limited: true, error } when the server says to slow down.
  async info(token) {
    const { data } = await invokeAsDoorLink("doorLinks", { body: { action: "info", token } });
    return data;
  },
};

// Call an edge function as a link holder. Resolves to { data } like
// functions.invoke, also when the server refuses with a JSON body that has an
// `error` text. Throws only when there is no such answer (no network).
async function invokeAsDoorLink(name, options) {
  const { data, error } = await supabase.functions.invoke(name, options);
  if (!error) return { data };
  let refused = null;
  try {
    refused = await error.context?.json?.();
  } catch { /* no body */ }
  if (refused && typeof refused === "object" && refused.error) {
    return { data: { valid: false, ...refused } };
  }
  throw new Error(error.message);
}

// ---------------------------------------------------------------------------
// Door scanners: one validateQR request with nothing decided here. Resolves to
// { status, data, retryAfter } for every HTTP answer (data is the JSON body, or
// null when there is none) and throws when no answer came back (no network,
// aborted, a body that is not JSON). lib/scanRequest.js decides what is
// retried and what the scanner shows. `doorLinkToken` makes it a scanner-link
// request (x-door-link header); without it the signed-in session is used.
// ---------------------------------------------------------------------------
const doorScan = {
  async send(body, { doorLinkToken = null, signal = undefined } = {}) {
    const { data, error } = await supabase.functions.invoke("validateQR", {
      body: body ?? {},
      signal,
      ...(doorLinkToken ? { headers: { "x-door-link": doorLinkToken } } : {}),
    });
    if (!error) return { status: 200, data: data && typeof data === "object" ? data : null, retryAfter: null };
    // FunctionsHttpError and FunctionsRelayError carry the Response.
    const res = error.context;
    if (!res || typeof res.status !== "number") throw new Error(error.message);
    let parsed = null;
    try {
      parsed = await res.json();
    } catch { /* empty or not JSON */ }
    const retryAfter = Number(res.headers?.get?.("Retry-After"));
    return { status: res.status, data: parsed, retryAfter: Number.isFinite(retryAfter) ? retryAfter : null };
  },
};

export const api = { entities, auth, functions, integrations, admin, businesses, push, djs, profiles, safety, social, appConfig, wallet, shortLinks, guestlistLinks, doorLinks, doorScan };
