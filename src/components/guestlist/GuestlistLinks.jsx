import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Check, ChevronDown, Copy, Lock, Mail, Pencil, Plus, Share2 } from "lucide-react";
import { api } from "@/api/data";
import { cn } from "@/lib/utils";
import { appBaseUrl } from "@/lib/appUrl";
import { shareUrl } from "@/lib/native";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/components/ui/use-toast";

// The host's guestlist links: a password if they want one, then send it. People
// who open one ask for a place; they land in Requests and the link itself lets
// nobody in. Counts come from the guestlist that is already on the page.
const linkUrl = (l) => `${appBaseUrl()}/g/${l.token}`;
const GOING = ["approved", "invited", "checked_in"];

// What stops a link from taking requests, or "".
function linkStopped(l, used) {
  if (l.turned_off_at) return "Off";
  if (l.closes_at && new Date(l.closes_at) <= new Date()) return "Closed";
  if (l.max_people && used >= l.max_people) return "Full";
  return "";
}

// timestamptz -> the value of a datetime-local input, in the host's own time.
const toLocal = (iso) => {
  if (!iso) return "";
  const d = new Date(iso);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60e3).toISOString().slice(0, 16);
};

export default function GuestlistLinks({ event, links, guests, onChange, onSeeRequests }) {
  const { toast } = useToast();
  const [editing, setEditing] = useState(links.length ? null : "new"); // null | "new" | link
  const [copied, setCopied] = useState("");

  function flash(id) {
    setCopied(id);
    setTimeout(() => setCopied(""), 1800);
  }
  // Link and password in one message, ready to paste in a group chat.
  const message = (l) => `Request guestlist for ${event.title}\n${linkUrl(l)}${l.password ? `\nPassword: ${l.password}` : ""}`;
  async function copy(l) {
    try {
      await navigator.clipboard.writeText(message(l));
      flash(l.id);
    } catch {
      toast({ title: "Couldn't copy", description: linkUrl(l) });
    }
  }
  async function share(l) {
    const r = await shareUrl({
      title: `Guestlist · ${event.title}`,
      text: `Request guestlist for ${event.title}${l.password ? ` (password: ${l.password})` : ""}`,
      url: linkUrl(l),
    });
    if (r === "copied") copy(l);
  }
  async function toggle(l, on) {
    try {
      onChange(await api.guestlistLinks.update(l.id, { turned_off_at: on ? null : new Date().toISOString() }));
    } catch (e) {
      toast({ title: "Couldn't change the link", description: e?.message, variant: "destructive" });
    }
  }

  if (editing) {
    return (
      <LinkForm event={event} link={editing === "new" ? null : editing} first={!links.length} count={links.length}
        onCancel={() => setEditing(null)} onSaved={(l) => { onChange(l); setEditing(null); }} />
    );
  }

  return (
    <div>
      <p className="font-heading font-bold text-xl">Send it out</p>
      <p className="text-sm text-muted-foreground mt-0.5 mb-4">People request, you approve. {event.is_paid ? "Everyone you approve gets in free." : ""}</p>
      <div className="space-y-3">
        {links.map((l) => {
          const from = guests.filter((g) => g.guest_link_id === l.id);
          const used = from.filter((g) => !["denied", "revoked"].includes(g.status)).length;
          const waiting = from.filter((g) => g.status === "requested").length;
          const stopped = linkStopped(l, used);
          return (
            <div key={l.id} className={cn("rounded-3xl p-[1.5px] bg-[linear-gradient(130deg,hsl(270_90%_65%),hsl(320_90%_62%),hsl(190_90%_60%))]", stopped && "bg-none bg-border")}>
              <div className="rounded-[22.5px] bg-card p-4">
                <div className="flex items-center gap-2">
                  <p className="flex-1 min-w-0 font-semibold truncate">{l.label}{stopped && <span className="ml-2 text-xs font-medium text-amber-300">{stopped}</span>}</p>
                  <button type="button" onClick={() => setEditing(l)} aria-label={`Edit ${l.label}`} className="w-9 h-9 grid place-items-center rounded-full text-muted-foreground"><Pencil className="w-4 h-4" /></button>
                  <Switch checked={!l.turned_off_at} onCheckedChange={(on) => toggle(l, on)} aria-label={`${l.label} is on`} />
                </div>
                <p className="text-[13px] text-muted-foreground truncate mt-1">{linkUrl(l).replace(/^https?:\/\//, "")}</p>
                {l.password && <p className="mt-2 inline-flex items-center gap-1.5 rounded-full bg-white/[0.07] px-3 py-1 text-sm"><Lock className="w-3.5 h-3.5 text-muted-foreground" /> <span className="font-semibold">{l.password}</span></p>}
                <div className="grid grid-cols-2 gap-2 mt-3.5">
                  <Button className="h-12 rounded-2xl gap-2 font-semibold" onClick={() => share(l)}><Share2 className="w-4 h-4" /> Share</Button>
                  <Button variant="secondary" className="h-12 rounded-2xl gap-2 font-semibold" onClick={() => copy(l)}>
                    {copied === l.id ? <><Check className="w-4 h-4 text-emerald-400" /> Copied</> : <><Copy className="w-4 h-4" /> Copy</>}
                  </Button>
                </div>
                {waiting > 0 ? (
                  <button type="button" onClick={onSeeRequests} className="mt-3 w-full h-11 rounded-2xl bg-amber-400/10 text-amber-300 text-sm font-semibold">{waiting} waiting · Review</button>
                ) : (
                  <p className="text-xs text-muted-foreground text-center mt-3">
                    {from.length ? `${from.length} asked · ${from.filter((g) => GOING.includes(g.status)).length} approved` : "No requests yet"}{l.max_people ? ` · limit ${l.max_people}` : ""}
                  </p>
                )}
              </div>
            </div>
          );
        })}
      </div>
      {guests.some((g) => g.guest_link_id) && <GuestTickets eventId={event.id} />}
      {guests.some((g) => g.guest_link_id) && <MissingDetails eventId={event.id} />}
      <button type="button" className="w-full h-12 mt-3 text-sm font-semibold text-muted-foreground flex items-center justify-center gap-1.5" onClick={() => setEditing("new")}><Plus className="w-4 h-4" /> Another link</button>
    </div>
  );
}

// Guests who asked before the link wanted a phone number and Instagram. The
// server counts them and picks who is emailed (remindGuestDetails); if it
// can't answer, nothing shows.
function MissingDetails({ eventId }) {
  const { toast } = useToast();
  const [asking, setAsking] = useState(false);
  const [sending, setSending] = useState(false);
  const { data, refetch } = useQuery({
    queryKey: ["missingGuestDetails", eventId],
    queryFn: async () => (await api.functions.invoke("remindGuestDetails", { event_id: eventId, count_only: true })).data,
    retry: false,
  });
  if (!data?.missing) return null;
  const { missing, due } = data;
  const people = (n) => `${n} ${n === 1 ? "person" : "people"}`;

  async function send() {
    if (sending) return;
    setSending(true);
    try {
      const { data: r } = await api.functions.invoke("remindGuestDetails", { event_id: eventId });
      const missed = (r.skipped || 0) + (r.failed || 0);
      toast(r.reason ? { title: r.reason } : { title: `${people(r.sent)} emailed`, description: missed ? `${missed} not sent.` : undefined });
      await refetch();
    } catch (e) {
      toast({ title: "Couldn't send the emails", description: e?.message, variant: "destructive" });
    }
    setSending(false);
    setAsking(false);
  }

  return (
    <div className="mt-3 rounded-3xl border border-border bg-secondary/40 p-4">
      <p className="text-sm font-semibold">{people(missing)} {missing === 1 ? "hasn't" : "haven't"} added their phone or Instagram</p>
      {!due ? (
        <p className="text-[13px] text-muted-foreground mt-1">Emailed in the last day.</p>
      ) : asking ? (
        <>
          <p className="text-[13px] text-muted-foreground mt-1">This emails {people(due)} now, asking them to finish their account.</p>
          <div className="grid grid-cols-2 gap-2 mt-3">
            <Button variant="secondary" className="h-12 rounded-2xl font-semibold" disabled={sending} onClick={() => setAsking(false)}>Cancel</Button>
            <Button className="h-12 rounded-2xl font-semibold" disabled={sending} onClick={send}>{sending ? "Sending…" : `Send ${due}`}</Button>
          </div>
        </>
      ) : (
        <Button variant="secondary" className="w-full h-12 rounded-2xl gap-2 font-semibold mt-3" onClick={() => setAsking(true)}><Mail className="w-4 h-4" /> Email a reminder</Button>
      )}
    </div>
  );
}

// Approved guests get no email when they are approved from a link. This emails
// them their ticket (QR code, details, Apple Wallet). The server counts them
// and picks who is emailed (emailGuestTickets), at most 25 a call, so this
// calls again until none are left. If it can't answer, nothing shows.
function GuestTickets({ eventId }) {
  const { toast } = useToast();
  const [asking, setAsking] = useState(false);
  const [sending, setSending] = useState(null); // emails sent so far, while sending
  const { data, refetch } = useQuery({
    queryKey: ["guestTicketEmails", eventId],
    queryFn: async () => (await api.functions.invoke("emailGuestTickets", { event_id: eventId, count_only: true })).data,
    retry: false,
  });
  if (!data?.approved) return null;
  const { due } = data;
  const tickets = (n) => `${n} ${n === 1 ? "ticket" : "tickets"}`;

  async function send() {
    if (sending !== null) return;
    let sent = 0;
    let failed = 0;
    let reason = "";
    setSending(0);
    try {
      for (;;) {
        const { data: r } = await api.functions.invoke("emailGuestTickets", { event_id: eventId });
        sent += r.sent || 0;
        failed = r.failed || 0;
        reason = r.reason || "";
        setSending(sent);
        if (reason || !r.left || !r.sent) break;
      }
      toast(reason && !sent ? { title: reason } : { title: `Tickets emailed to ${sent} ${sent === 1 ? "person" : "people"}`, description: failed ? `${failed} couldn't be sent. Try again in a minute.` : undefined });
    } catch (e) {
      toast({ title: "Couldn't send the tickets", description: e?.message, variant: "destructive" });
    }
    await refetch();
    setSending(null);
    setAsking(false);
  }

  return (
    <div className="mt-3 rounded-3xl border border-border bg-secondary/40 p-4">
      <p className="text-sm font-semibold">{due ? `${tickets(due)} not emailed yet` : "Everyone approved has their ticket by email"}</p>
      {!due ? null : asking ? (
        <>
          <p className="text-[13px] text-muted-foreground mt-1">Each approved guest gets their QR code, the event details and an Apple Wallet link.</p>
          <div className="grid grid-cols-2 gap-2 mt-3">
            <Button variant="secondary" className="h-12 rounded-2xl font-semibold" disabled={sending !== null} onClick={() => setAsking(false)}>Cancel</Button>
            <Button className="h-12 rounded-2xl font-semibold" disabled={sending !== null} onClick={send}>{sending !== null ? `Sending… ${sending}` : `Send ${due}`}</Button>
          </div>
        </>
      ) : (
        <Button variant="secondary" className="w-full h-12 rounded-2xl gap-2 font-semibold mt-3" onClick={() => setAsking(true)}><Mail className="w-4 h-4" /> Email their tickets</Button>
      )}
    </div>
  );
}

function LinkForm({ event, link, first, count, onCancel, onSaved }) {
  const [label, setLabel] = useState(link?.label ?? "");
  const [password, setPassword] = useState(link?.password ?? "");
  const [limit, setLimit] = useState(link?.max_people ? String(link.max_people) : "");
  const [closes, setCloses] = useState(toLocal(link?.closes_at));
  const [more, setMore] = useState(!!link || count > 0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  async function save(e) {
    e.preventDefault();
    if (saving) return;
    const pw = password.trim();
    if (pw && pw.length < 4) { setError("Use at least 4 characters for the password."); return; }
    const max = limit ? Number(limit) : null;
    if (max !== null && !(max >= 1 && max <= 10000)) { setError("The limit can be 1 to 10,000."); return; }
    if (closes && new Date(closes) <= new Date() && closes !== toLocal(link?.closes_at)) { setError("The closing time has passed."); return; }
    setSaving(true);
    setError("");
    const values = {
      label: label.trim() || (count ? `Guestlist ${count + 1}` : "Guestlist"),
      password: pw || null, max_people: max, closes_at: closes ? new Date(closes).toISOString() : null,
    };
    if (link && !label.trim()) values.label = link.label;
    try {
      onSaved(link ? await api.guestlistLinks.update(link.id, values) : await api.guestlistLinks.create(event.id, values));
    } catch (err) {
      setError(err?.message || "Couldn't save the link.");
      setSaving(false);
    }
  }

  const box = "bg-secondary/50 border-border h-12 rounded-2xl";
  return (
    <form onSubmit={save}>
      <p className="font-heading font-bold text-xl">{link ? "Edit link" : "Guestlist link"}</p>
      <p className="text-sm text-muted-foreground mt-0.5">People open it and request. You approve.</p>

      <label className="block text-sm font-medium mt-5">Password <span className="text-muted-foreground font-normal">(optional)</span>
        <div className="relative mt-2">
          <Lock className="absolute left-4 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
          <Input value={password} onChange={(e) => { setPassword(e.target.value); setError(""); }} maxLength={30} autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false}
            placeholder="A word or 4 digits" className="pl-11 h-14 rounded-2xl bg-secondary/50 border-border text-lg font-semibold placeholder:font-normal placeholder:text-base" />
        </div>
      </label>

      <button type="button" onClick={() => setMore(!more)} aria-expanded={more} className="mt-4 text-sm font-medium text-muted-foreground flex items-center gap-1">
        More options <ChevronDown className={cn("w-4 h-4 transition-transform", more && "rotate-180")} />
      </button>
      {more && (
        <div className="mt-3 space-y-3">
          <label className="block text-sm font-medium">Name <span className="text-muted-foreground font-normal">(only you see it)</span>
            <Input value={label} onChange={(e) => setLabel(e.target.value)} maxLength={60} placeholder="e.g. Sam's list" className={cn(box, "mt-1.5")} />
          </label>
          <div className="grid grid-cols-[2fr_3fr] gap-2.5">
            <label className="block text-sm font-medium min-w-0">Limit
              <Input value={limit} onChange={(e) => setLimit(e.target.value.replace(/\D/g, "").slice(0, 5))} inputMode="numeric" placeholder="No limit" className={cn(box, "mt-1.5")} />
            </label>
            <label className="block text-sm font-medium min-w-0">Closes
              <Input type="datetime-local" value={closes} onChange={(e) => setCloses(e.target.value)} className={cn(box, "mt-1.5 min-w-0 px-2.5 text-[13px]")} />
            </label>
          </div>
        </div>
      )}

      {error && <p role="alert" className="text-sm text-red-400 mt-3">{error}</p>}
      <Button type="submit" disabled={saving} className="w-full h-14 rounded-2xl text-base font-bold mt-5">{saving ? "Saving…" : link ? "Save" : "Create link"}</Button>
      {!first && <button type="button" onClick={onCancel} className="w-full h-11 mt-1 text-sm font-medium text-muted-foreground">Cancel</button>}
    </form>
  );
}
