import { Fragment, useState, useEffect, useRef } from "react";
import { useParams, useNavigate } from "react-router-dom";
import { api } from "@/api/data";
import {
  ArrowLeft, Search, UserPlus, Download, Check, X, Clock, RotateCcw, ChevronRight, User,
  Ticket, Link2, Mail, Plus, Loader2, ListChecks, ArrowUpDown,
} from "lucide-react";
import { eventZone, eventStartTs, eventEndTs } from "@/lib/eventTime";
import { buildGuestlistCsv } from "@/lib/eventExport";
import { downloadCsv, slugForFilename } from "@/lib/csv";
import { Button, buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { Input } from "@/components/ui/input";
import { useToast } from "@/components/ui/use-toast";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Drawer, DrawerContent, DrawerTitle } from "@/components/ui/drawer";
import LoadingSpinner from "../components/LoadingSpinner";
import Avatar from "../components/Avatar";
import { useProfiles } from "@/hooks/useProfiles";
import PhoneInput from "@/components/PhoneInput";
import { normalizePhone, formatPhoneDisplay } from "@/lib/phone";
import FriendProfile from "../components/FriendProfile";
import { activeSort, groupOf, hasTickets, SORT_LABELS, sortGuests, sortOptions, tierOf, tierOrder } from "@/lib/guestSort";
import AddPeople from "@/components/guestlist/AddPeople";
import GuestlistLinks from "@/components/guestlist/GuestlistLinks";

export default function GuestlistManagement() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { toast } = useToast();
  const [event, setEvent] = useState(null);
  // List filter (chips), then the Sort sheet: the order (null = the list's own
  // default), one ticket tier, and only guests with a plus-one.
  const [filter, setFilter] = useState("all");
  const [sortChoice, setSortChoice] = useState(null);
  const [tier, setTier] = useState(null);
  const [onlyPlusOnes, setOnlyPlusOnes] = useState(false);
  const [sortOpen, setSortOpen] = useState(false);
  const [addTab, setAddTab] = useState("people");
  // Guests about to be emailed their invite, once the host confirms.
  const [emailTargets, setEmailTargets] = useState(null);
  const [emailing, setEmailing] = useState(false);
  // Guestlist links: null until loaded (also when that failed: the row stays hidden).
  const [links, setLinks] = useState(null);
  const [linksOpen, setLinksOpen] = useState(false);
  // Requests about to be approved together, once the host confirms.
  const [approveTargets, setApproveTargets] = useState(null);
  const [guests, setGuests] = useState([]);
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(true);
  const [addOpen, setAddOpen] = useState(false);
  const [newGuest, setNewGuest] = useState({ name: "", email: "", phone: "" });
  const [adding, setAdding] = useState(false);
  const [importText, setImportText] = useState("");
  const [importing, setImporting] = useState(false);
  const csvRef = useRef(null);
  const [friends, setFriends] = useState([]);
  const [me, setMe] = useState(null);
  const [viewProfile, setViewProfile] = useState(null);
  // Guest whose pass is about to be revoked; set by the action sheet, cleared by the confirm dialog.
  const [revokeTarget, setRevokeTarget] = useState(null);
  const [revoking, setRevoking] = useState(false);
  const [plusOneTarget, setPlusOneTarget] = useState(null);
  const [plusOneName, setPlusOneName] = useState("");
  const [savingPlusOne, setSavingPlusOne] = useState(false);
  // The guest whose action sheet (bottom drawer) is open.
  const [actionTarget, setActionTarget] = useState(null);
  // Multi-select / bulk actions.
  const [selectMode, setSelectMode] = useState(false);
  const [selected, setSelected] = useState(() => new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  // Per-row in-flight lock so a fast double-tap can't fire the same action twice
  // (e.g. approving a guest sends ONE ticket email). Ref = synchronous guard.
  const busyRef = useRef(new Set());
  const [busyKeys, setBusyKeys] = useState(() => new Set());
  const markBusy = (key, on) => {
    if (on) busyRef.current.add(key);
    else busyRef.current.delete(key);
    setBusyKeys(new Set(busyRef.current));
  };
  const { data: profiles } = useProfiles(guests.map((g) => g.guest_email).filter(Boolean));

  useEffect(() => {
    loadData();
    loadFriends();
    api.guestlistLinks.list(id).then(setLinks).catch((e) => console.error(e));
  }, [id]);

  async function loadFriends() {
    try {
      const user = await api.auth.me();
      setMe(user);
      const sent = await api.entities.FriendRequest.filter({ sender_email: user.email, status: "accepted" });
      const received = await api.entities.FriendRequest.filter({ receiver_email: user.email, status: "accepted" });
      const friendList = [
        ...sent.map((r) => ({ name: r.receiver_name, email: r.receiver_email, picture: r.receiver_picture })),
        ...received.map((r) => ({ name: r.sender_name, email: r.sender_email, picture: r.sender_picture })),
      ];
      setFriends(friendList);
    } catch (e) {
      console.error(e);
    }
  }

  async function loadData() {
    try {
      const events = await api.entities.Event.filter({ id });
      if (events.length) setEvent(events[0]);
      const entries = await api.entities.GuestlistEntry.filterAll({ event_id: id }, "-created_date");
      setGuests(entries);
    } catch (e) {
      console.error(e);
    } finally {
      setLoading(false);
    }
  }

  async function updateStatus(guest, status) {
    if (busyRef.current.has(guest.id)) return;
    markBusy(guest.id, true);
    try {
      const updates = { status };
      if (status === "approved" && !guest.qr_secret) {
        updates.qr_secret = crypto.randomUUID();
      }
      await api.entities.GuestlistEntry.update(guest.id, updates);
      const statusLabel = { waitlist: "moved to waitlist", approved: "approved", denied: "removed", revoked: "revoked" }[status] || status;
      toast({ title: `Guest ${statusLabel}` });
      // Email the guest their free ticket (QR + pass link) once approved.
      if (status === "approved") {
        emailApproved([guest]).then((text) => text && toast({ title: `Guest ${statusLabel}`, description: text }));
      }
      await loadData();
    } finally {
      markBusy(guest.id, false);
    }
  }

  // A guest's +1 is captured with the plus-one's name so it shows under the
  // guest on the list, on their pass, and at the door. The guest stays a single
  // entry (one person) that carries the +1; validateQR gates the door reveal on
  // event.plus_one_allowed too.
  function openPlusOne(guest) {
    setPlusOneTarget(guest);
    setPlusOneName(guest.plus_one_name || "");
  }

  async function savePlusOne() {
    if (!plusOneTarget || savingPlusOne) return;
    setSavingPlusOne(true);
    try {
      await api.entities.GuestlistEntry.update(plusOneTarget.id, {
        plus_one: true,
        plus_one_name: plusOneName.trim() || null,
      });
      toast({ title: "Plus-one saved" });
      setPlusOneTarget(null);
      loadData();
    } catch (e) {
      toast({ title: e?.message || "Couldn't save plus-one", variant: "destructive" });
    } finally {
      setSavingPlusOne(false);
    }
  }

  async function removePlusOne() {
    if (!plusOneTarget || savingPlusOne) return;
    setSavingPlusOne(true);
    try {
      await api.entities.GuestlistEntry.update(plusOneTarget.id, { plus_one: false, plus_one_name: null });
      toast({ title: "Plus-one removed" });
      setPlusOneTarget(null);
      loadData();
    } catch (e) {
      toast({ title: e?.message || "Couldn't remove plus-one", variant: "destructive" });
    } finally {
      setSavingPlusOne(false);
    }
  }

  // Revoking kills a working pass, so it only fires after the host confirms in the dialog.
  async function confirmRevoke() {
    if (!revokeTarget || revoking) return;
    setRevoking(true);
    try {
      await updateStatus(revokeTarget, "revoked");
      setRevokeTarget(null);
    } catch (e) {
      toast({ title: e?.message || "Could not revoke pass", variant: "destructive" });
    } finally {
      setRevoking(false);
    }
  }

  // Check a guest in (or undo) by name via the atomic, authorized validateQR path.
  async function checkIn(guest, undo = false) {
    if (busyRef.current.has(guest.id)) return;
    markBusy(guest.id, true);
    try {
      const { data } = await api.functions.invoke("validateQR", {
        guestlist_entry_id: guest.id,
        action: undo ? "uncheck" : "check_in",
      });
      if (data?.valid === false && !data?.already_used) throw new Error(data.error || "Check-in failed");
      toast({ title: undo ? "Check-in undone" : data?.already_used ? "Already checked in" : "Checked in" });
      await loadData();
    } catch (e) {
      toast({ title: e?.message || "Check-in failed", variant: "destructive" });
    } finally {
      markBusy(guest.id, false);
    }
  }

  // Email guests their invite (server: managers only, one email per guest).
  // Returns what happened in words. A failed email never undoes the add: the
  // guest is on the list and can be emailed again from the page.
  async function emailInvites(entries, resend = false) {
    const ids = entries.filter((g) => g?.id && g.guest_email).map((g) => g.id);
    if (!ids.length) return "";
    try {
      const { data } = await api.functions.invoke("sendGuestInvite", { event_id: id, entry_ids: ids, resend });
      if (data?.reason) return data.reason;
      const sent = data?.sent || 0;
      const one = ids.length === 1;
      if (one && sent) return "Invite emailed.";
      if (one) return data?.failed ? "The invite email couldn't be sent." : resend ? "Not sent: they were emailed in the last hour, or opted out of emails." : "No email sent: they opted out of DoorMan emails.";
      const missed = ids.length - sent;
      return `${sent} invite${sent === 1 ? "" : "s"} emailed.${missed ? ` ${missed} not sent.` : ""}`;
    } catch (e) {
      console.error(e);
      return "The invite email couldn't be sent.";
    }
  }

  // Tell guests the host said yes. People from a guestlist link get no email:
  // they asked with an account, so the link page and the app show their pass.
  async function emailApproved(all) {
    const list = all.filter((g) => !g.guest_link_id);
    if (event?.is_paid) return emailInvites(list.filter((g) => !g.order_id));
    for (const g of list) {
      if (g.guest_email) api.functions.invoke("sendTicketEmail", { entry_id: g.id }).catch(() => {});
    }
    return "";
  }

  async function sendEmailTargets() {
    if (!emailTargets || emailing) return;
    setEmailing(true);
    const result = await emailInvites(emailTargets);
    setEmailing(false);
    setEmailTargets(null);
    toast({ title: result });
    loadData();
  }

  async function resendInvite(guest) {
    if (busyRef.current.has(guest.id)) return;
    markBusy(guest.id, true);
    const result = await emailInvites([guest], true);
    toast({ title: result });
    await loadData();
    markBusy(guest.id, false);
  }

  const isOnList = (email) => guests.some((g) => (g.guest_email || "").toLowerCase() === (email || "").toLowerCase());

  async function addPerson(person) {
    if (busyRef.current.has(person.email)) return;
    if (isOnList(person.email)) {
      toast({ title: "Already on guestlist", variant: "destructive" });
      return;
    }
    markBusy(person.email, true);
    try {
      const entry = await api.entities.GuestlistEntry.create({
        event_id: id,
        guest_email: person.email,
        guest_name: person.name,
        guest_phone: "",
        status: "invited",
        source: "manual",
        qr_secret: crypto.randomUUID(),
      });
      const emailed = await emailInvites([entry]);
      toast({ title: `${person.name || "Guest"} is on the list`, description: emailed });
      await loadData();
    } catch (e) {
      toast({ title: e?.message || "Couldn't add them", variant: "destructive" });
    } finally {
      markBusy(person.email, false);
    }
  }

  async function addGuest() {
    const email = newGuest.email.trim().toLowerCase();
    const phone = normalizePhone(newGuest.phone);
    if (!email && !phone) {
      toast({ title: "Email or phone required", variant: "destructive" });
      return;
    }
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      toast({ title: "Check the email address", variant: "destructive" });
      return;
    }
    if ((email && isOnList(email)) || (phone && guests.some((g) => normalizePhone(g.guest_phone || "") === phone))) {
      toast({ title: "Guest already on list", variant: "destructive" });
      return;
    }
    setAdding(true);
    try {
      const entry = await api.entities.GuestlistEntry.create({
        event_id: id,
        guest_email: email,
        guest_name: newGuest.name,
        guest_phone: phone,
        status: "invited",
        source: "manual",
        qr_secret: crypto.randomUUID(),
      });
      const emailed = email ? await emailInvites([entry]) : "No email address, so let them know yourself.";
      toast({ title: "Guest added!", description: emailed });
      setNewGuest({ name: "", email: "", phone: "" });
      setAddOpen(false);
      loadData();
    } catch (e) {
      toast({ title: e?.message || "Couldn't add them", variant: "destructive" });
    } finally {
      setAdding(false);
    }
  }

  // Parse pasted/CSV lines into {name, email}. A line is "Name, email", just an
  // email, or just a name; the email is whichever column contains an "@".
  function parseGuestLines(text) {
    return text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((line) => {
      const cols = line.split(/[,\t;]/).map((c) => c.trim()).filter(Boolean);
      const email = (cols.find((c) => c.includes("@")) || "").toLowerCase();
      const name = cols.find((c) => !c.includes("@")) || (email ? email.split("@")[0] : "");
      return { name, email };
    });
  }

  async function importGuests(parsed) {
    if (importing) return;
    // Dedupe within the batch and against the current list (by email); keep
    // email-less rows (a name-only door entry) since they can't collide.
    const have = new Set(guests.map((g) => (g.guest_email || "").toLowerCase()).filter(Boolean));
    const seen = new Set();
    const rows = [];
    for (const r of parsed) {
      if (r.email) {
        if (have.has(r.email) || seen.has(r.email)) continue;
        seen.add(r.email);
      } else if (!r.name) {
        continue;
      }
      rows.push({
        event_id: id,
        guest_email: r.email,
        guest_name: r.name,
        guest_phone: "",
        status: "invited",
        source: "manual",
        qr_secret: crypto.randomUUID(),
      });
    }
    if (!rows.length) {
      toast({ title: "No new guests to add", description: "They were blank or already on the list.", variant: "destructive" });
      return;
    }
    setImporting(true);
    try {
      const created = await api.entities.GuestlistEntry.bulkCreate(rows);
      const skipped = parsed.length - rows.length;
      const emailed = await emailInvites(created);
      toast({
        title: `${rows.length} added to the guestlist`,
        description: [emailed, skipped > 0 ? `${skipped} skipped (blank or already on the list).` : ""].filter(Boolean).join(" ") || undefined,
      });
      setImportText("");
      setAddOpen(false);
      await loadData();
    } catch (e) {
      toast({ title: e?.message || "Import failed", variant: "destructive" });
    } finally {
      setImporting(false);
    }
  }

  function onCsvFile(e) {
    const file = e.target.files && e.target.files[0];
    e.target.value = ""; // allow re-picking the same file later
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const lines = String(reader.result || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      // Drop a header row like "name,email" (no @, mentions a column name).
      if (lines.length && !lines[0].includes("@") && /name|email|guest/i.test(lines[0])) lines.shift();
      importGuests(parseGuestLines(lines.join("\n")));
    };
    reader.onerror = () => toast({ title: "Couldn't read that file", variant: "destructive" });
    reader.readAsText(file);
  }

  async function exportCsv() {
    const day = new Date().toISOString().slice(0, 10);
    try {
      await downloadCsv(`${slugForFilename(event?.title)}-guestlist-${day}.csv`, buildGuestlistCsv({ guests }));
    } catch (e) {
      toast({ title: "Export failed", description: e?.message, variant: "destructive" });
    }
  }

  async function approveAll() {
    if (!approveTargets || bulkBusy) return;
    setBulkBusy(true);
    try {
      const ids = new Set(await api.guestlistLinks.approve(approveTargets.map((g) => g.id)));
      const done = approveTargets.filter((g) => ids.has(g.id));
      setApproveTargets(null);
      await loadData();
      const emailed = await emailApproved(done);
      toast({ title: `${done.length} approved`, description: emailed || undefined });
      loadData();
    } catch (e) {
      toast({ title: e?.message || "Couldn't approve them", variant: "destructive" });
      loadData();
    } finally {
      setBulkBusy(false);
    }
  }

  // ---- selection / bulk ----
  const exitSelect = () => { setSelectMode(false); setSelected(new Set()); };
  const toggleSel = (g) => setSelected((prev) => {
    const next = new Set(prev);
    if (next.has(g.id)) next.delete(g.id); else next.add(g.id);
    return next;
  });
  async function bulkApply(status) {
    if (bulkBusy || selected.size === 0) return;
    setBulkBusy(true);
    const targets = guests.filter((g) => selected.has(g.id));
    try {
      for (const g of targets) {
        const updates = { status };
        if (status === "approved" && !g.qr_secret) updates.qr_secret = crypto.randomUUID();
        await api.entities.GuestlistEntry.update(g.id, updates);
      }
      const emailed = status === "approved" ? await emailApproved(targets) : "";
      const label = { approved: "approved", waitlist: "moved to waitlist", denied: "removed" }[status] || status;
      toast({ title: `${targets.length} guest${targets.length === 1 ? "" : "s"} ${label}`, description: emailed || undefined });
      exitSelect();
      await loadData();
    } catch (e) {
      toast({ title: e?.message || "Bulk action failed", variant: "destructive" });
    } finally {
      setBulkBusy(false);
    }
  }

  // ---- per-guest action sheet ----
  // Close the sheet, then run the action (a short defer lets the drawer finish
  // closing before another dialog — plus-one / revoke — opens over it).
  function runAction(fn) {
    setActionTarget(null);
    setTimeout(fn, 160);
  }
  function actionsFor(g) {
    const a = [];
    if (["requested", "waitlist", "denied", "revoked"].includes(g.status)) {
      const reapprove = g.status === "denied" || g.status === "revoked";
      a.push({ key: "approve", label: reapprove ? "Re-approve" : "Approve", tone: "approve", Icon: Check, run: () => updateStatus(g, "approved") });
    }
    if (["approved", "invited"].includes(g.status)) {
      a.push({ key: "checkin", label: "Check in", tone: "approve", Icon: Check, run: () => checkIn(g) });
    }
    if (g.status === "checked_in") {
      a.push({ key: "undo", label: "Undo check-in", tone: "muted", Icon: RotateCcw, run: () => checkIn(g, true) });
    }
    if (["requested", "approved", "invited"].includes(g.status)) {
      a.push({ key: "waitlist", label: "Move to waitlist", tone: "wait", Icon: Clock, run: () => updateStatus(g, "waitlist") });
    }
    if (event?.plus_one_allowed && g.status !== "checked_in") {
      a.push({ key: "plus", label: g.plus_one ? "Edit plus-one" : "Add a plus-one", tone: "muted", Icon: UserPlus, run: () => openPlusOne(g) });
    }
    if ((g.status === "invited" || (g.status === "approved" && event?.is_paid)) && !g.order_id && g.guest_email) {
      a.push({ key: "email", label: g.invite_emailed_at ? "Email the invite again" : "Email the invite", tone: "muted", Icon: Mail, run: () => resendInvite(g) });
    }
    a.push({ key: "profile", label: "View profile", tone: "muted", Icon: User, run: () => setViewProfile(g) });
    if (["requested", "waitlist"].includes(g.status)) {
      a.push({ key: "deny", label: "Remove", tone: "deny", Icon: X, run: () => updateStatus(g, "denied") });
    } else if (["approved", "invited"].includes(g.status)) {
      a.push({ key: "revoke", label: "Revoke pass", tone: "deny", Icon: X, run: () => setRevokeTarget(g) });
    }
    return a;
  }

  const importCount = importText.trim() ? parseGuestLines(importText).length : 0;
  const q = search.trim().toLowerCase();
  // Digits-only match lets "07700" find a stored "+447700…".
  const qDigits = q.replace(/\D/g, "").replace(/^0/, "");
  const matches = (g) => !q
    || (g.guest_name || "").toLowerCase().includes(q)
    || (g.guest_email || "").toLowerCase().includes(q)
    || (g.plus_one_name || "").toLowerCase().includes(q)
    || (g.guest_phone || "").includes(q)
    || (g.guest_instagram || "").toLowerCase().includes(q.replace(/^@/, ""))
    || (g.guest_link_label || "").toLowerCase().includes(q)
    || (!!qDigits && (g.guest_phone || "").replace(/\D/g, "").includes(qDigits));

  // Groups (whole list, not the search).
  const requests = guests.filter((g) => g.status === "requested");
  const expected = guests.filter((g) => GOING.includes(g.status));
  const inside = expected.filter((g) => g.status === "checked_in");
  const notIn = expected.filter((g) => g.status !== "checked_in");
  const ticketHolders = expected.filter((g) => g.order_id);
  const onList = expected.filter((g) => !g.order_id);
  const others = guests.filter((g) => ["waitlist", "denied", "revoked"].includes(g.status));
  const plusOnes = expected.filter((g) => g.plus_one).length;
  // Added by a manager and never emailed (before this existed, or it failed).
  // Or accepted from a guestlist link of a paid event, when the email failed.
  const notEmailed = event?.status === "published" && !isOver(event)
    ? guests.filter((g) => g.status === "invited" && !g.order_id && g.guest_email && !g.invite_emailed_at)
    : [];
  const capacity = event?.capacity || null;
  const tierNames = tierOrder(ticketHolders);
  const night = isEventNight(event) || inside.length > 0;

  if (loading) return <LoadingSpinner fullScreen />;

  const filters = [
    { id: "all", label: night ? "Everyone" : "Coming", n: expected.length },
    ...(night ? [{ id: "notin", label: "Not in yet", n: notIn.length }, { id: "in", label: "In", n: inside.length }] : []),
    { id: "requests", label: "Requests", n: requests.length, hot: true },
    ...(ticketHolders.length ? [{ id: "tickets", label: "Tickets", n: ticketHolders.length }] : []),
    { id: "list", label: "Guestlist", n: onList.length },
    { id: "other", label: "Waitlist & removed", n: others.length },
  ];
  const activeFilter = filters.some((f) => f.id === filter) ? filter : "all";
  const sorts = sortOptions(activeFilter, { tickets: ticketHolders.length > 0, checkedIn: inside.length > 0 });
  const sort = activeSort(activeFilter, sortChoice, sorts);
  // A search looks through the whole list, so a filter that was left on never
  // hides someone who is standing at the door.
  const activeTier = !q && hasTickets(activeFilter) && tierNames.includes(tier) ? tier : null;
  const activePlusOnes = !q && onlyPlusOnes;
  const inView = { all: expected, notin: notIn, in: inside, requests, tickets: ticketHolders, list: onList, other: others }[activeFilter];
  const list = sortGuests(inView.filter((g) => matches(g)
    && (!activeTier || tierOf(g) === activeTier) && (!activePlusOnes || g.plus_one)), sort, tierNames);
  // What the host changed from the normal view, said under the chips.
  const sortChanged = sort === sortChoice && sort !== activeSort(activeFilter, null, sorts);
  const narrowed = !!(activeTier || activePlusOnes);
  const showAgo = ["purchase", "newest", "oldest"].includes(sort);
  const pickFilter = (change) => { change(); setSelected(new Set()); };
  const resetSort = () => pickFilter(() => { setSortChoice(null); setTier(null); setOnlyPlusOnes(false); });
  // Someone who asked for a place and has since bought a ticket.
  const buyers = new Set(ticketHolders.map((g) => (g.guest_email || "").toLowerCase()).filter(Boolean));
  const withTicket = (g) => (g.status === "requested" && buyers.has((g.guest_email || "").toLowerCase()) ? { ...g, has_ticket: true } : g);

  // "Approve all" takes what the host sees (a search narrows it), less anyone
  // who has bought a ticket since they asked.
  const approvable = activeFilter === "requests" ? list.filter((g) => !withTicket(g).has_ticket) : [];
  const showRequestCard = activeFilter === "all" && requests.length > 0 && !q && !selectMode;
  const zone = eventZone(event);
  const clock = (ts) => (ts ? new Date(ts).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: zone }) : "");

  const rowProps = (g) => ({
    guest: withTicket(g),
    picture: profiles?.[g.guest_email?.toLowerCase()]?.picture,
    selectMode,
    selected: selected.has(g.id),
    busy: busyKeys.has(g.id),
    night,
    inAt: clock(g.checked_in_at),
    showAgo,
    onOpen: setActionTarget,
    onToggle: toggleSel,
    onCheckIn: (x) => checkIn(x, x.status === "checked_in"),
    onApprove: (x) => updateStatus(x, "approved"),
    onDecline: (x) => updateStatus(x, "denied"),
  });

  const sheet = actionTarget ? withTicket(guests.find((g) => g.id === actionTarget.id) || actionTarget) : null;

  // Requests waiting and invites not emailed: under the search on a phone,
  // under the numbers on a computer.
  const nudges = (
    <>
      {showRequestCard && (
        <button type="button" onClick={() => setFilter("requests")}
          className="w-full mt-2 rounded-2xl border border-amber-400/25 bg-amber-400/5 p-3 text-left">
          <div className="flex items-center justify-between">
            <p className="text-sm font-semibold"><span className="text-amber-300">{requests.length} request{requests.length === 1 ? "" : "s"}</span> waiting</p>
            <span className="text-xs text-amber-300 flex items-center gap-0.5">Review <ChevronRight className="w-3.5 h-3.5" /></span>
          </div>
          <div className="flex -space-x-2 mt-2">
            {requests.slice(0, 6).map((g) => (
              <span key={g.id} className="rounded-full ring-2 ring-background">
                <Avatar src={profiles?.[g.guest_email?.toLowerCase()]?.picture} name={g.guest_name || g.guest_email} email={g.guest_email} size="w-7 h-7" textClass="text-[10px]" />
              </span>
            ))}
          </div>
        </button>
      )}

      {notEmailed.length > 0 && ["all", "list"].includes(activeFilter) && !q && !selectMode && (
        <div className="mt-2 rounded-2xl border border-sky-400/25 bg-sky-400/5 p-3 flex items-center gap-3">
          <Mail className="w-4 h-4 text-sky-300 shrink-0" />
          <p className="flex-1 min-w-0 text-sm">
            <span className="font-semibold">{notEmailed.length} guest{notEmailed.length === 1 ? " hasn't" : "s haven't"}</span> been emailed {notEmailed.length === 1 ? "an invite" : "their invites"}
          </p>
          <Button size="sm" className="rounded-full h-9 px-3.5 shrink-0" onClick={() => setEmailTargets(notEmailed)}>Email {notEmailed.length === 1 ? "now" : "them"}</Button>
        </div>
      )}
    </>
  );

  return (
    <div className={cn("max-w-lg mx-auto px-4 pt-4 lg:max-w-[1240px] lg:px-10 lg:pt-8", selectMode ? "pb-28" : "pb-8 lg:pb-16")}>
      {/* Header */}
      <div className="flex items-center gap-1.5 mb-3 lg:mb-8 lg:gap-3">
        <Button variant="ghost" size="icon" className="rounded-full shrink-0" onClick={() => (selectMode ? exitSelect() : navigate(-1))} aria-label="Back">
          <ArrowLeft className="w-5 h-5" />
        </Button>
        <div className="flex-1 min-w-0">
          <h1 className="font-heading font-bold text-lg leading-tight lg:text-[36px] lg:tracking-[-0.02em]">Guestlist</h1>
          <p className="text-xs lg:text-sm lg:mt-1 text-muted-foreground flex items-center gap-1 min-w-0">
            {selectMode ? `${selected.size} selected` : (
              <>
                <span className="truncate">{event?.title}</span>
                {night && <span className="shrink-0 text-emerald-400">· Tonight</span>}
              </>
            )}
          </p>
        </div>
        {selectMode ? (
          <Button variant="ghost" size="sm" className="rounded-full" onClick={exitSelect}>Cancel</Button>
        ) : (
          <>
            <button type="button" className={cn(buttonVariants({ variant: "ghost", size: "icon" }), "rounded-full shrink-0")}
              onClick={exportCsv} disabled={guests.length === 0} aria-label="Export guestlist as CSV" title="Export CSV">
              <Download className="w-4 h-4" />
            </button>
            <button type="button" className={cn(buttonVariants({ variant: "ghost", size: "icon" }), "rounded-full shrink-0")}
              onClick={() => setSelectMode(true)} disabled={guests.length === 0} aria-label="Select guests" title="Select guests">
              <ListChecks className="w-4 h-4" />
            </button>
            <Button size="sm" className="rounded-full h-9 px-3 gap-1.5 shrink-0" onClick={() => setAddOpen(true)}>
              <UserPlus className="w-4 h-4" /> Add
            </Button>
          </>
        )}
      </div>

      {/* On a computer: numbers and links on the left, the list on the right. */}
      <div className="lg:grid lg:grid-cols-[380px_minmax(0,1fr)] lg:gap-8 lg:items-start">
      <div className="lg:sticky lg:top-6 lg:space-y-3">
      {/* Summary */}
      {night ? (
        <div className="rounded-3xl border border-border/60 bg-gradient-to-br from-emerald-500/10 via-secondary/40 to-secondary/40 p-4">
          <div className="flex items-end justify-between gap-3">
            <div>
              <p className="text-[11px] uppercase tracking-wider text-emerald-300/80">Inside now</p>
              <p className="font-heading font-bold text-4xl tabular-nums leading-none mt-1">
                {inside.length}<span className="text-lg text-muted-foreground font-semibold"> / {expected.length}</span>
              </p>
            </div>
            <Arrivals guests={inside} />
          </div>
          <div className="h-2 rounded-full bg-white/10 mt-3 overflow-hidden">
            <div className="h-full rounded-full bg-emerald-400 transition-all" style={{ width: `${expected.length ? (inside.length / expected.length) * 100 : 0}%` }} />
          </div>
          <div className="grid grid-cols-3 gap-2 mt-3">
            <Stat n={notIn.length} label="Not in yet" onClick={() => setFilter("notin")} />
            <Stat n={plusOnes} label="Plus-ones" />
            <Stat n={requests.length} label="Requests" amber={requests.length > 0} onClick={() => setFilter("requests")} />
          </div>
        </div>
      ) : (
        <div className="rounded-3xl border border-border/60 bg-secondary/40 p-4">
          <div className="flex items-end justify-between gap-3">
            <div>
              <p className="text-[11px] uppercase tracking-wider text-muted-foreground">Coming</p>
              <p className="font-heading font-bold text-4xl tabular-nums leading-none mt-1">
                {expected.length}{capacity ? <span className="text-lg text-muted-foreground font-semibold"> / {capacity}</span> : null}
              </p>
            </div>
            <p className="text-xs text-muted-foreground text-right">
              {capacity ? <>{Math.max(0, capacity - expected.length)} spaces left<br /></> : null}
              {plusOnes > 0 && <span className="text-foreground">+{plusOnes} plus-one{plusOnes === 1 ? "" : "s"}</span>}
            </p>
          </div>
          {capacity && (
            <div className="h-2 rounded-full bg-white/10 mt-3 overflow-hidden flex">
              <div className="h-full bg-primary" style={{ width: `${Math.min(100, (ticketHolders.length / capacity) * 100)}%` }} />
              <div className="h-full bg-sky-400" style={{ width: `${Math.min(100, (onList.length / capacity) * 100)}%` }} />
            </div>
          )}
          <div className="flex gap-4 mt-2 text-[11px] text-muted-foreground">
            {ticketHolders.length > 0 && <span className="flex items-center gap-1.5"><span className="w-2 h-2 rounded-full bg-primary" /> {ticketHolders.length} with tickets</span>}
            <span className="flex items-center gap-1.5"><span className="w-2 h-2 rounded-full bg-sky-400" /> {onList.length} on the guestlist</span>
          </div>
        </div>
      )}

      {/* Guestlist links: people ask, the host decides. */}
      {links && event && !isOver(event) && !selectMode && (
        <button type="button" onClick={() => { setLinksOpen(true); loadData(); }}
          className="w-full mt-2.5 lg:mt-0 rounded-2xl border border-border/60 bg-secondary/40 px-3.5 py-3 lg:py-4 flex items-center gap-3 text-left lg:hover:bg-secondary/60 transition-colors">
          <Link2 className="w-5 h-5 text-primary shrink-0" />
          <span className="flex-1 min-w-0">
            <span className="block text-sm font-semibold">Guestlist link</span>
            <span className="block text-xs text-muted-foreground truncate">
              {links.length ? `${links.length} link${links.length === 1 ? "" : "s"} · ${guests.filter((g) => g.guest_link_id).length} asked` : "Send it out, people ask, you accept"}
            </span>
          </span>
          <ChevronRight className="w-4 h-4 text-muted-foreground shrink-0" />
        </button>
      )}

      <div className="hidden lg:block">{nudges}</div>
      </div>

      <div className="min-w-0">
      {/* Search + filters: stay at the top while the list scrolls. */}
      <div className="sticky top-[env(safe-area-inset-top)] z-20 -mx-4 px-4 pt-3 pb-2 bg-background/85 backdrop-blur-xl lg:top-0 lg:mx-0 lg:px-0 lg:pt-0 lg:pb-3">
        <div className="flex gap-2">
          <div className="relative flex-1 min-w-0">
            <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
            <Input value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search guests"
              placeholder={night ? "Find a guest…" : "Name, email or phone"}
              className="pl-10 bg-secondary/60 border-border h-12 rounded-2xl text-base" />
          </div>
          <button type="button" onClick={() => setSortOpen(true)} aria-haspopup="dialog"
            className={cn("shrink-0 h-12 px-4 rounded-2xl border text-sm font-semibold flex items-center gap-2 active:scale-95 transition-transform",
              sortChanged || narrowed ? "bg-primary/20 border-primary text-primary" : "bg-secondary/60 border-border")}>
            <ArrowUpDown className="w-4 h-4" /> Sort
          </button>
        </div>
        <div className="flex gap-1.5 overflow-x-auto mt-2.5 -mx-4 px-4 lg:mx-0 lg:px-0 lg:flex-wrap lg:overflow-visible [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {filters.map((f) => (
            <button key={f.id} type="button" onClick={() => pickFilter(() => setFilter(f.id))}
              aria-pressed={activeFilter === f.id}
              className={cn("shrink-0 h-8 px-3 rounded-full text-xs font-medium flex items-center gap-1.5 border transition-colors",
                activeFilter === f.id ? "bg-foreground text-background border-foreground" : "border-border text-muted-foreground hover:text-foreground")}>
              {f.label}
              <span className={cn("tabular-nums", activeFilter === f.id ? "opacity-50" : f.hot && f.n ? "text-amber-400" : "opacity-60")}>{f.n}</span>
            </button>
          ))}
        </div>
        {(sortChanged || narrowed) && (
          <div className="flex items-center gap-2 mt-2 text-xs">
            <p className="flex-1 min-w-0 truncate text-muted-foreground" role="status">
              {[sortChanged && SORT_LABELS[sort], activeTier && `${activeTier} only`, activePlusOnes && "Plus-ones only"].filter(Boolean).join(" · ")}
              {narrowed && <span className="tabular-nums"> · {list.length} guest{list.length === 1 ? "" : "s"}</span>}
            </p>
            <button type="button" onClick={resetSort} className="shrink-0 h-7 px-2 -mr-2 font-semibold text-primary">Reset</button>
          </div>
        )}
      </div>

      <div className="lg:hidden">{nudges}</div>

      {activeFilter === "requests" && approvable.length > 1 && !selectMode && (
        <div className="mt-2 mb-2.5">
          <button type="button" onClick={() => setApproveTargets(approvable)} disabled={bulkBusy}
            className="w-full h-14 rounded-2xl bg-emerald-500 text-black font-heading font-bold text-base flex items-center justify-center gap-2 active:scale-[0.98] transition-transform disabled:opacity-60">
            <Check className="w-5 h-5" strokeWidth={3} /> Approve all {approvable.length}
          </button>
          <button type="button" onClick={() => { setSelected(new Set()); setSelectMode(true); }}
            className="w-full h-9 mt-0.5 text-xs font-medium text-muted-foreground">Choose who to approve</button>
        </div>
      )}

      {/* List */}
      <div className="mt-2 space-y-1.5">
        {list.length === 0 && (
          <div className="py-14 text-center text-sm text-muted-foreground">
            {q ? (
              <>No one matches “{search.trim()}”.{" "}
                <button type="button" className="text-primary font-medium" onClick={() => { setNewGuest((p) => ({ ...p, name: search.trim() })); setAddTab("one"); setAddOpen(true); }}>Add them</button>
              </>
            ) : narrowed ? (
              <>No one here matches.{" "}<button type="button" className="text-primary font-medium" onClick={resetSort}>Show everyone</button></>
            ) : EMPTY[activeFilter]}
          </div>
        )}
        {list.map((g, i) => (
          <Fragment key={g.id}>
            {sort === "tier" && (i === 0 || groupOf(list[i - 1]) !== groupOf(g)) && (
              <h2 className={cn("flex items-center justify-between px-1 pb-0.5 text-xs font-semibold text-muted-foreground", i > 0 && "pt-4")}>
                <span className="truncate text-foreground">{groupOf(g)}</span>
                <span className="tabular-nums">{list.filter((x) => groupOf(x) === groupOf(g)).length}</span>
              </h2>
            )}
            <GuestRow {...rowProps(g)} />
          </Fragment>
        ))}
      </div>
      </div>
      </div>

      {/* Bulk action bar (select mode) */}
      {selectMode && (
        <div className="fixed inset-x-0 left-[var(--side-nav,0px)] bottom-0 z-40 px-4 pt-6 pb-[calc(12px+env(safe-area-inset-bottom,0px))] bg-gradient-to-t from-background via-background to-transparent pointer-events-none">
          <div className="max-w-lg mx-auto flex gap-2 rounded-2xl border border-border bg-card p-2 shadow-xl pointer-events-auto">
            <Button onClick={() => bulkApply("approved")} disabled={!selected.size || bulkBusy} className="flex-1 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white">
              Approve{selected.size ? ` ${selected.size}` : ""}
            </Button>
            <Button onClick={() => bulkApply("waitlist")} disabled={!selected.size || bulkBusy} variant="secondary" className="flex-1 rounded-xl">
              Waitlist
            </Button>
            <Button onClick={() => bulkApply("denied")} disabled={!selected.size || bulkBusy} className="flex-1 rounded-xl bg-red-600 hover:bg-red-500 text-white">
              Remove
            </Button>
          </div>
        </div>
      )}

      {/* Guest card */}
      <Drawer open={!!sheet} onOpenChange={(open) => { if (!open) setActionTarget(null); }}>
        <DrawerContent className="bg-card border-border">
          <DrawerTitle className="sr-only">{sheet?.guest_name || "Guest"}</DrawerTitle>
          {sheet && (
            <GuestCard
              g={sheet}
              picture={profiles?.[sheet.guest_email?.toLowerCase()]?.picture}
              inAt={clock(sheet.checked_in_at)}
              busy={busyKeys.has(sheet.id)}
              plusOneAllowed={!!event?.plus_one_allowed}
              actions={actionsFor(sheet)}
              onRun={runAction}
              onCheckIn={() => checkIn(sheet, sheet.status === "checked_in")}
              onApprove={() => updateStatus(sheet, "approved")}
              onDecline={() => runAction(() => updateStatus(sheet, "denied"))}
              onPlusOne={() => runAction(() => openPlusOne(sheet))}
            />
          )}
        </DrawerContent>
      </Drawer>

      {/* Sort and filter */}
      <Drawer open={sortOpen} onOpenChange={setSortOpen}>
        <DrawerContent className="bg-card border-border">
          <div className="max-w-lg mx-auto w-full px-4 pb-6 pt-1 max-h-[80vh] overflow-y-auto">
            <div className="flex items-center justify-between h-9">
              <DrawerTitle className="font-heading font-bold text-lg">Sort by</DrawerTitle>
              {(sortChanged || narrowed) && <button type="button" onClick={resetSort} className="text-sm font-semibold text-primary h-9 px-1">Reset</button>}
            </div>
            <div role="radiogroup" aria-label="Sort by" className="mt-2 rounded-2xl bg-secondary/40 border border-border/60 divide-y divide-border/60">
              {sorts.map((o) => (
                <button key={o} type="button" role="radio" aria-checked={sort === o}
                  onClick={() => { setSortChoice(o); setSortOpen(false); }}
                  className={cn("w-full h-12 px-4 flex items-center justify-between text-[15px] text-left", sort === o ? "font-semibold text-primary" : "")}>
                  {SORT_LABELS[o]} {sort === o && <Check className="w-5 h-5" />}
                </button>
              ))}
            </div>
            {((hasTickets(activeFilter) && tierNames.length > 1) || inView.some((g) => g.plus_one)) && (
              <>
                <p className="font-heading font-bold text-lg mt-5">Show only</p>
                <div className="flex flex-wrap gap-2 mt-2.5">
                  {hasTickets(activeFilter) && tierNames.length > 1 && tierNames.map((t) => (
                    <OnlyChip key={t} on={tier === t} label={t} n={inView.filter((g) => tierOf(g) === t).length}
                      onClick={() => pickFilter(() => setTier(tier === t ? null : t))} />
                  ))}
                  {inView.some((g) => g.plus_one) && (
                    <OnlyChip on={onlyPlusOnes} label="With a plus-one" n={inView.filter((g) => g.plus_one).length}
                      onClick={() => pickFilter(() => setOnlyPlusOnes(!onlyPlusOnes))} />
                  )}
                </div>
                <Button className="w-full h-12 rounded-xl mt-5" onClick={() => setSortOpen(false)}>
                  Show {list.length} guest{list.length === 1 ? "" : "s"}
                </Button>
              </>
            )}
          </div>
        </DrawerContent>
      </Drawer>

      {/* Guestlist links */}
      <Drawer open={linksOpen} onOpenChange={setLinksOpen}>
        <DrawerContent className="bg-card border-border">
          <DrawerTitle className="sr-only">Guestlist links</DrawerTitle>
          <div className="max-w-lg mx-auto w-full px-4 pb-6 pt-1 max-h-[80vh] overflow-y-auto">
            {event && links && (
              <GuestlistLinks event={event} links={links} guests={guests}
                onChange={(l) => setLinks((prev) => (prev.some((x) => x.id === l.id) ? prev.map((x) => (x.id === l.id ? l : x)) : [...prev, l]))}
                onSeeRequests={() => { setLinksOpen(false); setFilter("requests"); }} />
            )}
          </div>
        </DrawerContent>
      </Drawer>

      {/* Add guests */}
      <Drawer open={addOpen} onOpenChange={setAddOpen}>
        <DrawerContent className="bg-card border-border">
          <DrawerTitle className="sr-only">Add guests</DrawerTitle>
          <div className="max-w-lg mx-auto w-full px-4 pb-6 pt-1 max-h-[80vh] overflow-y-auto">
            <p className="font-heading font-bold text-lg">Add guests</p>
            <p className="text-xs text-muted-foreground mt-0.5 mb-3">
              {event?.is_paid ? "Everyone you add gets in free. To sell to them, share the event link instead." : "Everyone you add gets a pass straight away."}
            </p>
            <div role="tablist" className="grid grid-cols-3 gap-1 p-1 rounded-xl bg-secondary/60 border border-border mb-4">
              {[["people", "Find people"], ["one", "By email"], ["list", "Paste a list"]].map(([v, l]) => (
                <button key={v} type="button" role="tab" aria-selected={addTab === v} onClick={() => setAddTab(v)}
                  className={cn("rounded-lg py-2 text-xs font-medium", addTab === v ? "bg-primary text-primary-foreground" : "text-muted-foreground")}>{l}</button>
              ))}
            </div>

            {addTab === "people" && (
              <AddPeople friends={friends} myEmail={me?.email} onList={isOnList} busy={(email) => busyKeys.has(email)} onAdd={addPerson}
                onAddByEmail={(name) => { setNewGuest((p) => ({ ...p, name })); setAddTab("one"); }} />
            )}

            {addTab === "one" && (
              <div className="space-y-2.5">
                <Input placeholder="Name" value={newGuest.name} onChange={(e) => setNewGuest((p) => ({ ...p, name: e.target.value }))} className="bg-secondary/50 border-border h-12 rounded-xl" />
                <Input placeholder="Email" type="email" value={newGuest.email} onChange={(e) => setNewGuest((p) => ({ ...p, email: e.target.value }))} className="bg-secondary/50 border-border h-12 rounded-xl" />
                <PhoneInput value={newGuest.phone} onChange={(v) => setNewGuest((p) => ({ ...p, phone: v }))} placeholder="Phone" className="h-12" />
                <p className="text-[11px] text-muted-foreground">{event?.status === "published" ? "With an email, we send them an invite with a link to their pass. They open it by signing in or signing up with that email." : "An email or a phone number is needed. Invites can be emailed once the event is published."}</p>
                <Button className="w-full h-12 rounded-xl" onClick={addGuest} disabled={adding}>{adding ? "Adding…" : "Add to guestlist"}</Button>
              </div>
            )}

            {addTab === "list" && (
              <div className="space-y-2.5">
                <textarea value={importText} onChange={(e) => setImportText(e.target.value)} rows={5}
                  placeholder={"One per line: name, email\nMaya Osei, maya@example.com\ntom@example.com"}
                  className="w-full bg-secondary/50 border border-border rounded-xl p-3 text-sm resize-none outline-none focus:border-primary/50" />
                <div className="flex gap-2">
                  <Button className="flex-1 h-12 rounded-xl" onClick={() => importGuests(parseGuestLines(importText))} disabled={importing || !importText.trim()}>
                    {importing ? "Adding…" : importCount ? `Add ${importCount} guest${importCount === 1 ? "" : "s"}` : "Add guests"}
                  </Button>
                  <Button variant="outline" className="h-12 rounded-xl" onClick={() => csvRef.current?.click()} disabled={importing}>Upload CSV</Button>
                </div>
                <input ref={csvRef} type="file" accept=".csv,text/csv" hidden onChange={onCsvFile} />
                <p className="text-[11px] text-muted-foreground">{event?.status === "published" ? "Everyone with an email gets an invite with a link to their pass." : "Invites can be emailed once the event is published."} Anyone already on the list is skipped.</p>
              </div>
            )}
          </div>
        </DrawerContent>
      </Drawer>

      <AlertDialog open={!!approveTargets} onOpenChange={(open) => { if (!open && !bulkBusy) setApproveTargets(null); }}>
        <AlertDialogContent className="bg-card border-border max-w-sm rounded-xl">
          <AlertDialogHeader>
            <AlertDialogTitle className="font-heading">Approve all {approveTargets?.length}?</AlertDialogTitle>
            <AlertDialogDescription>
              {event?.is_paid ? "They all get in free, and their passes are ready straight away." : "Their passes are ready straight away."}
              {capacity ? ` That makes ${expected.length + (approveTargets?.length || 0)} of ${capacity}.` : ""}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={bulkBusy}>Not yet</AlertDialogCancel>
            <AlertDialogAction disabled={bulkBusy} className="bg-emerald-500 text-black hover:bg-emerald-400" onClick={(e) => { e.preventDefault(); approveAll(); }}>
              {bulkBusy ? "Approving…" : "Approve all"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={!!emailTargets} onOpenChange={(open) => { if (!open && !emailing) setEmailTargets(null); }}>
        <AlertDialogContent className="bg-card border-border max-w-sm rounded-xl">
          <AlertDialogHeader>
            <AlertDialogTitle className="font-heading">Email {emailTargets?.length} invite{emailTargets?.length === 1 ? "" : "s"}?</AlertDialogTitle>
            <AlertDialogDescription>
              Each guest gets one email with the event details and a link to their pass.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={emailing}>Not now</AlertDialogCancel>
            <AlertDialogAction disabled={emailing} onClick={(e) => { e.preventDefault(); sendEmailTargets(); }}>
              {emailing ? "Sending…" : "Send"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={!!revokeTarget} onOpenChange={(open) => { if (!open && !revoking) setRevokeTarget(null); }}>
        <AlertDialogContent className="bg-card border-border max-w-sm rounded-xl">
          <AlertDialogHeader>
            <AlertDialogTitle className="font-heading">
              Revoke {revokeTarget?.guest_name || revokeTarget?.guest_email || "this guest"}'s pass?
            </AlertDialogTitle>
            <AlertDialogDescription>
              Their QR pass will stop working at the door and they will see it as
              revoked. You can re-approve them later under Waitlist & removed.
              {revokeTarget?.order_id ? " This does not refund their ticket." : ""}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={revoking}>Keep pass</AlertDialogCancel>
            <AlertDialogAction className="bg-destructive text-destructive-foreground hover:bg-destructive/90" disabled={revoking}
              onClick={(e) => { e.preventDefault(); confirmRevoke(); }}>
              {revoking ? "Revoking..." : "Revoke pass"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Plus-one: capture who the guest is bringing so it shows under them. */}
      <Dialog open={!!plusOneTarget} onOpenChange={(open) => { if (!open && !savingPlusOne) setPlusOneTarget(null); }}>
        <DialogContent className="bg-card border-border max-w-sm rounded-xl">
          <DialogHeader>
            <DialogTitle className="font-heading">{plusOneTarget?.plus_one ? "Edit plus-one" : "Add a plus-one"}</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">
              Who is {plusOneTarget?.guest_name || "this guest"} bringing? They'll be admitted together as one guest.
            </p>
            <Input autoFocus placeholder="Plus-one's name (optional)" value={plusOneName} maxLength={80}
              onChange={(e) => setPlusOneName(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") savePlusOne(); }}
              className="bg-secondary/50 border-border h-11 rounded-xl" />
            <Button className="w-full h-11 rounded-xl bg-primary" onClick={savePlusOne} disabled={savingPlusOne}>
              {savingPlusOne ? "Saving..." : plusOneTarget?.plus_one ? "Save" : "Add plus-one"}
            </Button>
            {plusOneTarget?.plus_one && (
              <Button variant="ghost" className="w-full h-10 rounded-xl text-destructive hover:text-destructive hover:bg-destructive/10" onClick={removePlusOne} disabled={savingPlusOne}>
                Remove plus-one
              </Button>
            )}
          </div>
        </DialogContent>
      </Dialog>

      {viewProfile && (
        <FriendProfile
          friend={{ email: viewProfile.guest_email, name: viewProfile.guest_name, picture: profiles?.[viewProfile.guest_email?.toLowerCase()]?.picture }}
          myEmail={me?.email}
          myFriends={friends}
          onClose={() => setViewProfile(null)}
        />
      )}
    </div>
  );
}

const GOING = ["approved", "invited", "checked_in"];

const EMPTY = {
  all: "No one on the list yet. Tap Add to invite people.",
  notin: "Everyone is in.",
  in: "No one is checked in yet.",
  requests: "No requests waiting.",
  tickets: "No tickets sold yet.",
  list: "No one on the guestlist yet.",
  other: "No one on the waitlist or removed.",
};

// The door view (live counts, check-in buttons) is on from 6 hours before the
// start until 6 hours after the end (or 12 hours after the start with no end).
function isEventNight(event) {
  const start = eventStartTs(event);
  if (start == null) return false;
  const end = eventEndTs(event) ?? start + 6 * 3600e3;
  const now = Date.now();
  return now >= start - 6 * 3600e3 && now <= end + 6 * 3600e3;
}

// Over: the same end as the door view, so late arrivals can still be invited.
function isOver(event) {
  const start = eventStartTs(event);
  return start != null && Date.now() > (eventEndTs(event) ?? start + 6 * 3600e3) + 6 * 3600e3;
}

// Check-ins per 15 minutes over the last two hours.
function Arrivals({ guests }) {
  const now = Date.now();
  const bins = Array(8).fill(0);
  for (const g of guests) {
    const t = g.checked_in_at ? new Date(g.checked_in_at).getTime() : NaN;
    const i = 7 - Math.floor((now - t) / (15 * 60e3));
    if (i >= 0 && i < 8) bins[i]++;
  }
  const max = Math.max(1, ...bins);
  if (!bins.some(Boolean)) return null;
  return (
    <div className="text-right shrink-0" aria-label={`${bins[7]} checked in in the last 15 minutes`}>
      <div className="flex items-end gap-0.5 h-9 justify-end">
        {bins.map((b, i) => (
          <div key={i} className={cn("w-2 rounded-sm", i === 7 ? "bg-emerald-400" : "bg-emerald-400/40")} style={{ height: `${Math.max(6, (b / max) * 100)}%` }} />
        ))}
      </div>
      <p className="text-[10px] text-muted-foreground mt-1">{bins[7] ? `+${bins[7]} in the last 15 min` : "Arrivals, last 2 hours"}</p>
    </div>
  );
}

function OnlyChip({ on, label, n, onClick }) {
  return (
    <button type="button" onClick={onClick} aria-pressed={on}
      className={cn("h-10 px-4 rounded-full border text-sm font-medium flex items-center gap-2 max-w-full",
        on ? "bg-primary/20 border-primary text-primary" : "border-border")}>
      <span className="truncate">{label}</span> <span className="tabular-nums opacity-60">{n}</span>
    </button>
  );
}

function Stat({ n, label, amber = false, onClick = undefined }) {
  return (
    <button type="button" onClick={onClick} disabled={!onClick} className="rounded-xl bg-black/20 border border-white/5 px-2.5 py-2 text-left">
      <p className={cn("font-heading font-bold text-lg tabular-nums leading-none", amber && "text-amber-300")}>{n}</p>
      <p className="text-[10px] text-muted-foreground mt-1">{label}</p>
    </button>
  );
}

function ago(ts) {
  const m = Math.max(0, Math.round((Date.now() - new Date(ts).getTime()) / 60e3));
  if (m < 60) return `${m || 1}m`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h` : `${Math.round(h / 24)}d`;
}

// The line under a guest's name: how they got on the list.
function guestLine(g) {
  if (g.status === "requested") {
    const when = g.created_date || g.created_at ? `${ago(g.created_date || g.created_at)} ago` : "to come";
    return { Icon: Clock, text: g.has_ticket ? `Has a ticket · ${when}` : g.guest_instagram ? `@${g.guest_instagram} · ${when}` : g.guest_link_label ? `${g.guest_link_label} · ${when}` : `Asked ${when}`, cls: "text-amber-300" };
  }
  if (g.status === "waitlist") return { Icon: Clock, text: "Waitlist", cls: "text-muted-foreground" };
  if (g.status === "denied") return { Icon: X, text: "Removed", cls: "text-muted-foreground" };
  if (g.status === "revoked") return { Icon: X, text: "Pass revoked", cls: "text-muted-foreground" };
  if (g.order_id) return { Icon: Ticket, text: g.tier_name || "Ticket", cls: "text-violet-300" };
  if (g.guest_link_label) return { Icon: Link2, text: g.guest_link_label, cls: "text-sky-300" };
  if (g.source === "invite_link") return { Icon: Link2, text: "Joined with your invite link", cls: "text-sky-300" };
  if (g.source === "partiful") return { Icon: Mail, text: "Imported", cls: "text-sky-300" };
  return { Icon: Mail, text: "On the guestlist", cls: "text-sky-300" };
}

function GuestRow({ guest: g, picture, selectMode, selected, busy, night, inAt, showAgo, onOpen, onToggle, onCheckIn, onApprove, onDecline }) {
  const line = guestLine(g);
  const isIn = g.status === "checked_in";
  const canCheckIn = night && ["approved", "invited", "checked_in"].includes(g.status);
  const decide = g.status === "requested" || g.status === "waitlist";
  return (
    <div className={cn("flex items-center gap-3 rounded-2xl px-3 py-2.5 border",
      isIn ? "bg-emerald-500/[0.04] border-emerald-500/15" : "bg-secondary/30 border-border/40",
      ["denied", "revoked"].includes(g.status) && "opacity-60")}>
      <button type="button" onClick={() => (selectMode ? onToggle(g) : onOpen(g))} className="flex items-center gap-3 flex-1 min-w-0 text-left">
        {selectMode ? (
          <span className={cn("w-10 h-10 rounded-full border-2 grid place-items-center shrink-0 transition-colors", selected ? "bg-primary border-primary text-primary-foreground" : "border-border")}>
            {selected && <Check className="w-5 h-5" />}
          </span>
        ) : (
          <Avatar src={picture} name={g.guest_name || g.guest_email} email={g.guest_email} size="w-10 h-10" textClass="text-sm" />
        )}
        <div className="min-w-0">
          <p className="text-[15px] font-semibold truncate flex items-center gap-1.5">
            <span className="truncate">{g.guest_name || g.guest_email || "Guest"}</span>
            {g.plus_one && <span className="shrink-0 text-[10px] font-semibold px-1.5 py-0.5 rounded-md bg-white/10 text-white/80">+1</span>}
          </p>
          <p className={cn("text-xs truncate flex items-center gap-1", line.cls)}>
            <line.Icon className="w-3 h-3 shrink-0" /> <span className="truncate">{line.text}</span>
            {showAgo && g.status !== "requested" && g.created_date && <span className="shrink-0 text-muted-foreground">· {ago(g.created_date)} ago</span>}
          </p>
        </div>
      </button>
      {selectMode ? null : decide ? (
        <div className="flex gap-1.5 shrink-0">
          <button type="button" onClick={() => onDecline(g)} disabled={busy} aria-label={`Remove ${g.guest_name || "guest"}`}
            className="w-10 h-10 rounded-full border border-border grid place-items-center text-muted-foreground hover:text-red-400 disabled:opacity-40">
            <X className="w-4 h-4" />
          </button>
          <button type="button" onClick={() => onApprove(g)} disabled={busy} aria-label={`Approve ${g.guest_name || "guest"}`}
            className="w-10 h-10 rounded-full bg-emerald-500 text-black grid place-items-center disabled:opacity-40">
            {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-5 h-5" />}
          </button>
        </div>
      ) : canCheckIn ? (
        isIn ? (
          <button type="button" onClick={() => onOpen(g)} className="shrink-0 text-right" aria-label={`${g.guest_name || "Guest"} checked in at ${inAt}`}>
            <span className="text-xs font-semibold text-emerald-400 flex items-center gap-1 justify-end"><Check className="w-3.5 h-3.5" /> In</span>
            <span className="text-[10px] text-muted-foreground tabular-nums">{inAt}</span>
          </button>
        ) : (
          <button type="button" onClick={() => onCheckIn(g)} disabled={busy}
            className="shrink-0 h-9 min-w-[84px] px-3.5 rounded-full bg-foreground text-background text-xs font-bold disabled:opacity-50 grid place-items-center">
            {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : "Check in"}
          </button>
        )
      ) : (
        <button type="button" onClick={() => onOpen(g)} className="p-1 text-muted-foreground shrink-0" aria-label="Open">
          <ChevronRight className="w-4 h-4" />
        </button>
      )}
    </div>
  );
}

function GuestCard({ g, picture, inAt, busy, plusOneAllowed, actions, onRun, onCheckIn, onApprove, onDecline, onPlusOne }) {
  const line = guestLine(g);
  const going = ["approved", "invited", "checked_in"].includes(g.status);
  const isIn = g.status === "checked_in";
  const decide = ["requested", "waitlist", "denied", "revoked"].includes(g.status);
  const contact = [g.guest_email, formatPhoneDisplay(g.guest_phone)].filter(Boolean).join(" · ");
  // The big buttons cover check-in, approve and remove; the rest stay as a list.
  const rest = actions.filter((a) => !["checkin", "undo", "approve", "plus", ...(g.status === "requested" || g.status === "waitlist" ? ["deny"] : [])].includes(a.key));
  return (
    <div className="max-w-lg mx-auto w-full px-4 pb-6 pt-1 max-h-[80vh] overflow-y-auto">
      <div className="flex items-center gap-3">
        <Avatar src={picture} name={g.guest_name || g.guest_email} email={g.guest_email} size="w-14 h-14" textClass="text-lg" />
        <div className="min-w-0 flex-1">
          <p className="font-heading font-bold text-xl truncate">{g.guest_name || "Guest"}</p>
          <p className={cn("text-xs flex items-center gap-1", line.cls)}><line.Icon className="w-3 h-3" /> {line.text}</p>
        </div>
        {isIn && <span className="shrink-0 text-xs font-semibold px-2 py-1 rounded-full bg-emerald-500/15 text-emerald-300">In · {inAt}</span>}
      </div>

      {going && (
        <button type="button" onClick={onCheckIn} disabled={busy}
          className={cn("w-full h-14 rounded-2xl mt-5 font-heading font-bold text-[16px] flex items-center justify-center gap-2 disabled:opacity-60",
            isIn ? "bg-secondary text-foreground" : "bg-emerald-500 text-black")}>
          {busy ? <Loader2 className="w-5 h-5 animate-spin" /> : isIn ? <><RotateCcw className="w-5 h-5" /> Undo check-in</> : <><Check className="w-5 h-5" /> Check in{g.plus_one ? " with +1" : ""}</>}
        </button>
      )}
      {decide && (
        <div className={cn("grid gap-2 mt-5", g.status === "requested" || g.status === "waitlist" ? "grid-cols-2" : "grid-cols-1")}>
          {(g.status === "requested" || g.status === "waitlist") && (
            <button type="button" onClick={onDecline} disabled={busy} className="h-12 rounded-2xl border border-border font-semibold">Remove</button>
          )}
          <button type="button" onClick={onApprove} disabled={busy} className="h-12 rounded-2xl bg-emerald-500 text-black font-semibold">
            {g.status === "denied" || g.status === "revoked" ? "Re-approve" : "Approve"}
          </button>
        </div>
      )}

      <div className="mt-5 rounded-2xl bg-secondary/40 border border-border/60 divide-y divide-border/60 text-sm">
        {g.order_id && <InfoRow label="Ticket" value={g.tier_name || "Ticket"} />}
        {contact && <InfoRow label="Contact" value={contact} />}
        {g.guest_instagram && <InfoRow label="Instagram" value={<a href={`https://instagram.com/${g.guest_instagram}`} target="_blank" rel="noreferrer" className="text-primary">@{g.guest_instagram}</a>} />}
        {g.guest_link_label && <InfoRow label="Came from" value={g.guest_link_label} />}
        {g.invite_emailed_at && <InfoRow label="Invite emailed" value={`${ago(g.invite_emailed_at)} ago`} />}
        {(plusOneAllowed || g.plus_one) && (
          <div className="flex items-center justify-between gap-3 px-3.5 py-3">
            <span className="text-muted-foreground">Plus-one</span>
            {g.status === "checked_in"
              ? <span>{g.plus_one ? g.plus_one_name || "Yes" : "None"}</span>
              : (
                <button type="button" onClick={onPlusOne} className={cn("flex items-center gap-1 font-medium", g.plus_one ? "" : "text-primary")}>
                  {g.plus_one ? <>{g.plus_one_name || "Yes"} <ChevronRight className="w-3.5 h-3.5 text-muted-foreground" /></> : <><Plus className="w-3.5 h-3.5" /> Add</>}
                </button>
              )}
          </div>
        )}
      </div>

      {rest.length > 0 && (
        <div className="mt-3 space-y-1.5">
          {rest.map((a) => (
            <button key={a.key} type="button" onClick={() => onRun(a.run)}
              className={cn("w-full flex items-center gap-3 px-3.5 py-3 rounded-xl border border-border/50 text-sm font-medium hover:bg-secondary/60",
                a.tone === "deny" && "text-red-400 border-red-500/25")}>
              <a.Icon className="w-4 h-4" /> {a.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function InfoRow({ label, value }) {
  return (
    <div className="flex items-center justify-between gap-3 px-3.5 py-3">
      <span className="text-muted-foreground shrink-0">{label}</span>
      <span className="truncate text-right">{value}</span>
    </div>
  );
}
