import { currencySymbol } from "@/lib/money";
import { useState, useEffect } from "react";
import { useParams, useNavigate, Link } from "react-router-dom";
import { api } from "@/api/data";
import { ArrowLeft, Plus, Copy, Check, Trash2, ExternalLink, Pencil, ChevronDown, Pause, Play, Link2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import HomeButton from "@/components/HomeButton";
import { Input } from "@/components/ui/input";
import { useToast } from "@/components/ui/use-toast";
import LoadingSpinner from "@/components/LoadingSpinner";
import { getLinkDomain, setLinkDomain as persistLinkDomain, discountLabel, usesRemaining } from "@/lib/promoterRef";
import { withPreviewVersion } from "@/lib/appUrl";
import { EMAIL_NEEDED, EMAIL_RE, isEmailNeededError, promoterEmailError } from "@/lib/promoterEmail";
import { cleanName, linkNameError, isNameTakenError, isNameFormatError, isShortUrl, displayUrl, promoterShareUrl, hasEventSlug, eventSlugEditPath, LINK_NAME_HINT, NAME_TAKEN } from "@/lib/shortLinks";

// Colours for each selling promoter: the share bar, legend and avatar.
const SHARE_COLORS = ["#a78bfa", "#f472b6", "#22d3ee", "#fbbf24", "#34d399", "#fb923c"];

// 1234 -> "1,234"; 12.5 -> "12.50".
function formatAmount(n) {
  const v = Number(n || 0);
  return Number.isInteger(v)
    ? v.toLocaleString("en-GB")
    : v.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// Tickets per click as a percentage; a dash before anyone has clicked.
function conversion(tickets, clicks) {
  return clicks > 0 ? `${((tickets / clicks) * 100).toFixed(1)}%` : "—";
}

export default function PromoterPanel() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { toast } = useToast();
  const [event, setEvent] = useState(null);
  const [promoters, setPromoters] = useState([]);
  const [loading, setLoading] = useState(true);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [ctype, setCtype] = useState("percent");
  const [cvalue, setCvalue] = useState("");
  const [saving, setSaving] = useState(false);
  const [copiedCode, setCopiedCode] = useState("");
  const [linkDomain, setLinkDomain] = useState(getLinkDomain());
  const [domainInput, setDomainInput] = useState(getLinkDomain());
  const [dtype, setDtype] = useState("none");
  const [dvalue, setDvalue] = useState("");
  const [dmax, setDmax] = useState("");
  const [editDiscountId, setEditDiscountId] = useState(null);
  const [editDtype, setEditDtype] = useState("none");
  const [editDvalue, setEditDvalue] = useState("");
  const [editDmax, setEditDmax] = useState("");
  // Short link name (/e/<event slug>/<link name>): on add, and edited per promoter.
  const [linkName, setLinkName] = useState("");
  const [linkNameErr, setLinkNameErr] = useState("");
  const [editLinkId, setEditLinkId] = useState(null);
  const [editLinkName, setEditLinkName] = useState("");
  const [editLinkErr, setEditLinkErr] = useState("");
  const [savingLink, setSavingLink] = useState(false);
  // A promoter added with no email (zero commission) can be given one later.
  const [editEmailId, setEditEmailId] = useState(null);
  const [editEmail, setEditEmail] = useState("");
  const [editEmailErr, setEditEmailErr] = useState("");
  const [savingEmail, setSavingEmail] = useState(false);
  const [showAdd, setShowAdd] = useState(false);
  const [manageId, setManageId] = useState(null);

  useEffect(() => { load(); }, [id]);

  async function load() {
    try {
      const [events, proms] = await Promise.all([
        api.entities.Event.filter({ id }),
        api.entities.Promoter.filter({ event_id: id }),
      ]);
      if (!events.length) return navigate("/");
      if (!events[0].can_manage) return navigate(`/event/${id}`);
      setEvent(events[0]);
      setPromoters(proms.sort((a, b) =>
        Number(b.tickets_sold || 0) - Number(a.tickets_sold || 0) || Number(b.clicks || 0) - Number(a.clicks || 0)));
    } catch (e) {
      console.error(e);
    } finally {
      setLoading(false);
    }
  }

  // "" when the name is free and well formed (or empty), else the message.
  // The database enforces both again; this is the answer before the save.
  function checkLinkName(raw, exceptId) {
    const v = cleanName(raw);
    const bad = linkNameError(v);
    if (bad) return bad;
    if (v && promoters.some((p) => p.id !== exceptId && cleanName(p.link_name) === v)) return NAME_TAKEN;
    return "";
  }

  function linkSaveError(e) {
    if (isNameTakenError(e)) return NAME_TAKEN;
    if (isNameFormatError(e)) return LINK_NAME_HINT;
    return "";
  }

  async function addPromoter() {
    if (!name.trim() || cvalue === "") return;
    const nameProblem = checkLinkName(linkName);
    if (nameProblem) {
      setLinkNameErr(nameProblem);
      return;
    }
    const cleanEmail = email.trim().toLowerCase();
    // The email is how commission reaches a promoter. With a commission of 0
    // it may be left empty (the promoter is then for tracking only). A typed
    // 0 is needed: an empty commission field is not read as 0.
    const problem = promoterEmailError(cleanEmail, cvalue);
    if (problem) {
      toast({ title: problem.title, description: problem.description, variant: "destructive" });
      return;
    }
    setSaving(true);
    try {
      const code = Math.random().toString(36).substring(2, 10).toUpperCase();
      await api.entities.Promoter.create({
        event_id: id,
        name: name.trim(),
        email: cleanEmail || null,
        commission_type: ctype,
        commission_value: Number(cvalue),
        tracking_code: code,
        link_name: cleanName(linkName),
        status: "active",
        tickets_sold: 0,
        total_sales: 0,
        commission_owed: 0,
        commission_paid: 0,
        discount_type: dtype,
        discount_value: dtype === "none" ? 0 : Number(dvalue) || 0,
        discount_max_uses: dtype === "none" ? 0 : (Number(dmax) || 0),
        discount_used_count: 0,
        discount_given: 0,
      });
      setName(""); setEmail(""); setCvalue(""); setDtype("none"); setDvalue(""); setDmax("");
      setLinkName(""); setLinkNameErr("");
      setShowAdd(false);
      toast({ title: "Promoter added!" });
      load();
    } catch (e) {
      const problem = linkSaveError(e);
      if (problem) setLinkNameErr(problem);
      toast({
        title: "Could not add promoter",
        description: problem || (isEmailNeededError(e) ? EMAIL_NEEDED : undefined),
        variant: "destructive",
      });
    }
    setSaving(false);
  }

  async function toggleStatus(p) {
    await api.entities.Promoter.update(p.id, { status: p.status === "active" ? "disabled" : "active" });
    load();
  }

  async function removePromoter(p) {
    await api.entities.Promoter.delete(p.id);
    load();
  }

  async function saveDiscount(p) {
    const type = editDtype;
    const value = type === "none" ? 0 : Number(editDvalue) || 0;
    const maxUses = type === "none" ? 0 : (Number(editDmax) || 0);
    await api.entities.Promoter.update(p.id, {
      discount_type: type,
      discount_value: value,
      discount_max_uses: maxUses,
    });
    toast({ title: "Discount updated" });
    setEditDiscountId(null);
    load();
  }

  async function saveEmail(p) {
    const clean = editEmail.trim().toLowerCase();
    if (!clean || !EMAIL_RE.test(clean)) {
      setEditEmailErr("Enter a valid email address.");
      return;
    }
    setSavingEmail(true);
    try {
      await api.entities.Promoter.update(p.id, { email: clean });
      toast({ title: "Email saved" });
      setEditEmailId(null);
      load();
    } catch {
      setEditEmailErr("Couldn't save. Please try again.");
    }
    setSavingEmail(false);
  }

  function startEditLink(p) {
    setEditLinkId(p.id);
    setEditLinkName(p.link_name || "");
    setEditLinkErr("");
  }

  async function saveLinkName(p) {
    const problem = checkLinkName(editLinkName, p.id);
    if (problem) {
      setEditLinkErr(problem);
      return;
    }
    setSavingLink(true);
    try {
      await api.entities.Promoter.update(p.id, { link_name: cleanName(editLinkName) });
      toast({ title: cleanName(editLinkName) ? "Link name saved" : "Link name removed" });
      setEditLinkId(null);
      load();
    } catch (e) {
      setEditLinkErr(linkSaveError(e) || "Couldn't save. Please try again.");
    }
    setSavingLink(false);
  }

  function startEditDiscount(p) {
    setEditDiscountId(p.id);
    setEditDtype(p.discount_type || "none");
    setEditDvalue(p.discount_type && p.discount_type !== "none" ? String(p.discount_value || "") : "");
    setEditDmax(p.discount_max_uses ? String(p.discount_max_uses) : "");
  }

  function saveDomain() {
    const v = persistLinkDomain(domainInput);
    setLinkDomain(v);
    setDomainInput(v);
    toast({ title: "Link domain saved" });
  }

  function copyLink(p) {
    // Short link when the event has a slug and the promoter a link name (kept
    // clean, no ?v=); otherwise the long ?ref= link exactly as before.
    const base = promoterShareUrl(linkDomain, event, p);
    const link = isShortUrl(base)
      ? base
      : withPreviewVersion(base, event?.title, event?.cover_image, event?.description);
    navigator.clipboard.writeText(link);
    setCopiedCode(p.id);
    toast({ title: "Tracking link copied!" });
    setTimeout(() => setCopiedCode(""), 2000);
  }

  if (loading) return <LoadingSpinner fullScreen />;
  if (!event) return (
    <div className="max-w-lg mx-auto px-4 pt-10 text-center">
      <p className="text-sm text-muted-foreground">Couldn't load promoters.</p>
      <Button className="mt-4" onClick={() => navigate(`/event/${id}`)}>Back to event</Button>
    </div>
  );

  const cur = String(event.currency || "gbp").toLowerCase();
  const sym = currencySymbol(cur);
  const shortDomain = linkDomain.replace(/^https?:\/\//, "");
  // Without a short link name on the event every promoter link is the long
  // one, whatever link names the promoters have. Everyone who reaches this
  // page can edit the event (can_manage, checked in load), so the way to the
  // event's short link field is offered to all of them.
  const shortLinksOff = !hasEventSlug(event);
  const slugEditTo = eventSlugEditPath(id);
  const slugEditState = { from: "promoters" };
  const totalClicks = promoters.reduce((s, p) => s + Number(p.clicks || 0), 0);
  const totalTickets = promoters.reduce((s, p) => s + Number(p.tickets_sold || 0), 0);
  const totalSales = promoters.reduce((s, p) => s + Number(p.total_sales || 0), 0);
  const totalOwed = promoters.reduce((s, p) => s + Number(p.commission_owed || 0), 0);
  const activeCount = promoters.filter((p) => p.status === "active").length;
  // Commission owed is only shown where a commission exists (set now, or
  // earned earlier and not yet paid). Tracking-only promoters never show it.
  const showsOwed = (p) => Number(p.commission_value || 0) > 0 || Number(p.commission_owed || 0) > 0;
  const anyOwed = promoters.some(showsOwed);
  const sellers = promoters.filter((p) => Number(p.tickets_sold || 0) > 0);
  const colorOf = (p) => {
    const i = sellers.indexOf(p);
    return i === -1 ? "#52525b" : SHARE_COLORS[i % SHARE_COLORS.length];
  };
  const money = (n) => `${sym}${formatAmount(n)}`;

  const tiles = [
    { label: "Clicks", value: totalClicks.toLocaleString("en-GB"), hint: "times a link was opened" },
    { label: "Tickets", value: totalTickets.toLocaleString("en-GB"), hint: "bought through a link" },
    { label: "Conversion", value: conversion(totalTickets, totalClicks), hint: "tickets per click", tone: "text-emerald-400" },
  ];
  if (anyOwed) tiles.push({ label: "Commission owed", value: money(totalOwed), hint: "to promoters on commission", tone: "text-amber-400" });

  return (
    <div className="max-w-lg mx-auto px-4 pt-4 pb-10">
      <div className="flex items-center gap-3 mb-4">
        <Button variant="ghost" size="icon" className="rounded-full flex-shrink-0" onClick={() => navigate(`/event/${id}`)} aria-label="Back to event">
          <ArrowLeft className="w-5 h-5" />
        </Button>
        <div className="min-w-0 flex-1">
          <h1 className="font-heading font-bold text-xl leading-tight">Promoters</h1>
          <p className="text-xs text-muted-foreground truncate">{event.title}</p>
        </div>
        <HomeButton />
      </div>

      {/* Headline numbers across all promoters */}
      <div className="rounded-3xl p-[1.5px] bg-gradient-to-br from-violet-500/70 via-fuchsia-500/40 to-cyan-400/50">
        <div className="rounded-[22px] bg-card p-4">
          <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-muted-foreground">Sales through promoters</p>
          <p className="font-heading font-bold text-[40px] leading-none mt-2" data-testid="promoter-total-sales">{money(totalSales)}</p>
          <p className="text-[13px] text-muted-foreground mt-1.5">
            <b className="text-foreground">{totalTickets.toLocaleString("en-GB")}</b> {totalTickets === 1 ? "ticket" : "tickets"} from{" "}
            <b className="text-foreground">{totalClicks.toLocaleString("en-GB")}</b> link {totalClicks === 1 ? "click" : "clicks"}
            {" · "}{activeCount} active {activeCount === 1 ? "promoter" : "promoters"}
          </p>

          <div className={`grid gap-2 mt-4 ${tiles.length === 4 ? "grid-cols-2" : "grid-cols-3"}`}>
            {tiles.map((t) => (
              <div key={t.label} className="rounded-2xl bg-secondary/40 border border-border/50 px-3 py-2.5">
                <p className={`font-heading font-bold text-xl leading-none ${t.tone || ""}`}>{t.value}</p>
                <p className="text-[10px] uppercase tracking-wider text-muted-foreground mt-1.5">{t.label}</p>
                <p className="text-[10px] text-muted-foreground/70 mt-0.5 leading-snug">{t.hint}</p>
              </div>
            ))}
          </div>

          {sellers.length > 0 && (
            <div className="mt-4">
              <div className="flex items-center justify-between mb-1.5">
                <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-muted-foreground">Who&apos;s selling</p>
                <p className="text-[11px] text-muted-foreground/70">share of tickets</p>
              </div>
              <div className="h-2.5 rounded-full overflow-hidden flex bg-secondary/50">
                {sellers.map((p, i) => (
                  <div key={p.id} className={`h-full ${i ? "border-l-2 border-card" : ""}`}
                    style={{ width: `${(Number(p.tickets_sold) / totalTickets) * 100}%`, background: colorOf(p) }} />
                ))}
              </div>
              <div className="flex flex-wrap gap-x-3 gap-y-1 mt-2">
                {sellers.map((p) => (
                  <span key={p.id} className="flex items-center gap-1.5 text-[11px] text-foreground/75">
                    <span className="w-2 h-2 rounded-full" style={{ background: colorOf(p) }} />
                    {p.name} {Math.round((Number(p.tickets_sold) / totalTickets) * 100)}%
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Add promoter: a button that opens the form */}
      {!showAdd ? (
        <Button className="w-full h-12 rounded-2xl mt-4 font-semibold text-base gap-2" onClick={() => setShowAdd(true)}>
          <Plus className="w-4 h-4" /> Add promoter
        </Button>
      ) : (
        <div className="bg-card rounded-2xl border border-border p-4 mt-4 space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="font-heading font-semibold">New promoter</h3>
            <button onClick={() => setShowAdd(false)} className="text-sm text-muted-foreground hover:text-foreground">Cancel</button>
          </div>
          <Input placeholder="Name" value={name} onChange={(e) => setName(e.target.value)} className="h-11" aria-label="Promoter name" />
          <div className="flex gap-2">
            <select
              value={ctype}
              onChange={(e) => setCtype(e.target.value)}
              aria-label="Commission type"
              className="h-11 px-2 rounded-lg bg-secondary/50 border border-border text-sm flex-shrink-0"
            >
              <option value="percent">% of ticket</option>
              <option value="flat">Flat per ticket</option>
            </select>
            <Input
              type="number"
              placeholder={ctype === "percent" ? "%, or 0 for none" : `${sym}, or 0 for none`}
              value={cvalue}
              onChange={(e) => setCvalue(e.target.value)}
              aria-label="Commission"
              className="h-11 flex-1"
            />
          </div>
          <div>
            <Input placeholder="Their DoorMan email (optional)" value={email} onChange={(e) => setEmail(e.target.value)}
              autoCapitalize="none" autoCorrect="off" aria-label="Promoter email" className="h-11" />
            <p className="text-[11px] text-muted-foreground mt-1">Only needed if you pay them a commission.</p>
          </div>
          <div>
            {!shortLinksOff ? (
              <div className={`flex items-center rounded-lg bg-secondary/50 border h-11 px-3 ${linkNameErr ? "border-destructive" : "border-border"}`}>
                <span className="font-mono text-[12px] text-muted-foreground flex-shrink-0">{shortDomain}/e/{event.slug}/</span>
                <input
                  placeholder="name"
                  value={linkName}
                  onChange={(e) => {
                    const v = e.target.value.toLowerCase();
                    setLinkName(v);
                    setLinkNameErr(checkLinkName(v));
                  }}
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  maxLength={30}
                  aria-label="Short link name"
                  className="flex-1 min-w-0 bg-transparent outline-none font-mono text-[12px] placeholder:text-muted-foreground/50"
                />
              </div>
            ) : (
              <p className="text-[11px] text-muted-foreground leading-relaxed">
                For short links like <span className="font-mono">{shortDomain}/e/your-event/name</span>, set a short link name for the event in <Link to={slugEditTo} state={slugEditState} className="underline">Edit event</Link>.
              </p>
            )}
            {linkNameErr && <p className="text-[11px] text-destructive mt-1" role="alert">{linkNameErr}</p>}
          </div>
          <details className="text-sm" open={dtype !== "none"}>
            <summary className="text-muted-foreground cursor-pointer select-none">Guest discount (optional)</summary>
            <div className="flex gap-2 mt-2">
              <select
                value={dtype}
                onChange={(e) => setDtype(e.target.value)}
                aria-label="Discount type"
                className="h-10 px-2 rounded-lg bg-secondary/50 border border-border text-sm flex-shrink-0"
              >
                <option value="none">No discount</option>
                <option value="percent">% off</option>
                <option value="flat">Flat off</option>
              </select>
              <Input type="number" placeholder={dtype === "percent" ? "e.g. 15" : dtype === "flat" ? `e.g. 5.00 (${sym})` : ""}
                value={dvalue} onChange={(e) => setDvalue(e.target.value)} disabled={dtype === "none"} className="h-10 flex-1" />
              <Input type="number" placeholder="Max (0=∞)" value={dmax} onChange={(e) => setDmax(e.target.value)}
                disabled={dtype === "none"} className="h-10 w-24" />
            </div>
          </details>
          <Button className="w-full h-11 rounded-xl font-semibold" onClick={addPromoter} disabled={saving || !name.trim() || cvalue === ""}>
            {saving ? "Creating..." : "Create link"}
          </Button>
        </div>
      )}

      {/* Said once, above the list: why every link below is the long one */}
      {shortLinksOff && (
        <div className="mt-4 rounded-2xl border border-amber-400/30 bg-amber-400/10 p-4" data-testid="short-links-off">
          <div className="flex items-start gap-3">
            <Link2 className="w-4 h-4 text-amber-400 mt-0.5 flex-shrink-0" aria-hidden="true" />
            <div className="min-w-0">
              <p className="text-sm font-semibold">Short links are off for this event</p>
              <p className="text-[12px] text-muted-foreground leading-relaxed mt-1">
                Set the event&apos;s short link to turn every promoter link into{" "}
                <span className="font-mono break-all">{shortDomain}/e/&lt;name&gt;/&lt;promoter&gt;</span>.
                Until then promoters share the long link.
              </p>
            </div>
          </div>
          <Link
            to={slugEditTo}
            state={slugEditState}
            className="mt-3 w-full h-10 rounded-xl bg-primary text-primary-foreground hover:bg-primary/90 text-sm font-semibold flex items-center justify-center"
          >
            Set short link
          </Link>
        </div>
      )}

      {/* Promoters, best sellers first */}
      <div className="flex items-center justify-between mt-6 mb-2">
        <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-muted-foreground">Leaderboard</p>
        {promoters.length > 1 && <p className="text-[11px] text-muted-foreground/70">by tickets sold</p>}
      </div>
      <div className="space-y-3">
        {promoters.length === 0 && (
          <p className="text-sm text-muted-foreground text-center py-6">No promoters yet. Add one to create their tracking link.</p>
        )}
        {promoters.map((p, i) => {
          const sold = Number(p.tickets_sold || 0);
          const clicks = Number(p.clicks || 0);
          const owed = showsOwed(p);
          const label = discountLabel(p, sym);
          const rem = usesRemaining(p);
          const used = Number(p.discount_used_count || 0);
          const managing = manageId === p.id;
          const url = promoterShareUrl(linkDomain, event, p);
          const stats = [
            { label: "Clicks", value: clicks.toLocaleString("en-GB") },
            { label: "Sold", value: sold.toLocaleString("en-GB") },
            { label: "Sales", value: money(p.total_sales) },
            { label: "Conv.", value: conversion(sold, clicks), tone: "text-emerald-400" },
          ];
          if (owed) stats.push({ label: "Owed", value: money(p.commission_owed), tone: "text-amber-400" });
          return (
            <div key={p.id} className={`bg-card rounded-2xl border border-border p-4 ${p.status === "active" ? "" : "opacity-70"}`} data-testid="promoter-card">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-full grid place-items-center font-heading font-bold text-black flex-shrink-0"
                  style={{ background: colorOf(p) }} aria-hidden="true">
                  {(p.name || "?").trim().charAt(0).toUpperCase()}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <p className="font-heading font-semibold truncate">{p.name}</p>
                    {sold > 0 && i < 3 && promoters.length > 1 && <span className="text-[10px] font-bold text-muted-foreground">#{i + 1}</span>}
                    {p.status !== "active" && <span className="rounded-full bg-secondary text-[10px] px-2 py-0.5 text-muted-foreground">Paused</span>}
                  </div>
                  <p className="text-[12px] text-muted-foreground truncate">
                    {Number(p.commission_value || 0) > 0
                      ? (p.commission_type === "flat" ? `${money(p.commission_value)} per ticket` : `${p.commission_value}% per ticket`)
                      : "No commission"}
                  </p>
                  {label && (
                    <p className="text-[12px] text-emerald-400 truncate">
                      {label} · {used} used{rem !== null ? `, ${rem} left` : ""}
                    </p>
                  )}
                </div>
                <button
                  onClick={() => copyLink(p)}
                  className="h-9 px-3 rounded-xl bg-secondary hover:bg-secondary/80 text-[13px] font-semibold flex items-center gap-1.5 flex-shrink-0"
                >
                  {copiedCode === p.id ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                  {copiedCode === p.id ? "Copied" : "Copy link"}
                </button>
              </div>
              <p className={`font-mono text-[11px] text-muted-foreground mt-2 ${isShortUrl(url) ? "break-all" : "truncate"}`} data-testid="promoter-link">
                {displayUrl(url)}
              </p>

              <div className={`grid gap-1.5 mt-3 ${stats.length === 5 ? "grid-cols-5" : "grid-cols-4"}`}>
                {stats.map((s) => (
                  <div key={s.label} className="rounded-xl bg-secondary/40 px-1 py-2 text-center min-w-0">
                    <p className={`text-[14px] font-bold truncate ${s.tone || ""}`}>{s.value}</p>
                    <p className="text-[9px] uppercase tracking-wider text-muted-foreground mt-0.5">{s.label}</p>
                  </div>
                ))}
              </div>

              <button
                onClick={() => setManageId(managing ? null : p.id)}
                aria-expanded={managing}
                className="mt-3 w-full text-[13px] text-muted-foreground hover:text-foreground flex items-center justify-center gap-1"
              >
                {managing ? "Close" : "Manage"}
                <ChevronDown className={`w-3.5 h-3.5 transition-transform ${managing ? "rotate-180" : ""}`} />
              </button>

              {managing && (
                <div className="mt-2 pt-3 border-t border-border space-y-3">
                  <p className="text-[12px] text-muted-foreground truncate" data-testid="promoter-email">
                    {p.email ? <>Account: <span className="text-foreground/80">{p.email}</span></> : "No account linked"}
                  </p>

                  {shortLinksOff && (
                    <p className="text-[12px] text-amber-400/90 leading-relaxed" data-testid="promoter-short-link-off">
                      {p.link_name
                        ? <>Link name <span className="font-mono">{p.link_name}</span> is saved, but it is not in use: the event has no short link yet.</>
                        : <>A link name is not enough for a short link: the event has no short link yet.</>}
                    </p>
                  )}

                  {editEmailId === p.id && (
                    <div className="space-y-1.5">
                      <Input
                        type="email"
                        placeholder="Promoter's account email"
                        value={editEmail}
                        onChange={(e) => { setEditEmail(e.target.value); setEditEmailErr(""); }}
                        autoCapitalize="none"
                        autoCorrect="off"
                        aria-label={`Email for ${p.name}`}
                        className={`h-9 ${editEmailErr ? "border-destructive" : ""}`}
                      />
                      {editEmailErr && <p className="text-[11px] text-destructive" role="alert">{editEmailErr}</p>}
                      <div className="flex gap-2">
                        <Button size="sm" className="h-8 rounded-lg flex-1" onClick={() => saveEmail(p)} disabled={savingEmail}>Save email</Button>
                        <Button size="sm" variant="outline" className="h-8 rounded-lg" onClick={() => setEditEmailId(null)}>Cancel</Button>
                      </div>
                    </div>
                  )}

                  {editLinkId === p.id && (
                    <div className="space-y-2">
                      <Input
                        placeholder="e.g. reframe"
                        value={editLinkName}
                        onChange={(e) => {
                          const v = e.target.value.toLowerCase();
                          setEditLinkName(v);
                          setEditLinkErr(checkLinkName(v, p.id));
                        }}
                        autoCapitalize="none"
                        autoCorrect="off"
                        spellCheck={false}
                        maxLength={30}
                        aria-label={`Short link name for ${p.name}`}
                        className={`h-9 ${editLinkErr ? "border-destructive" : ""}`}
                      />
                      {editLinkErr
                        ? <p className="text-[11px] text-destructive" role="alert">{editLinkErr}</p>
                        : (
                          <p className="text-[10px] text-muted-foreground leading-relaxed">
                            {shortLinksOff
                              ? <>{LINK_NAME_HINT}. It is used once the event has a short link.</>
                              : <>{LINK_NAME_HINT}. Leave empty to use the long link.{p.link_name ? " Changing it breaks the short link they already shared." : ""}</>}
                          </p>
                        )}
                      <div className="flex gap-2">
                        <Button size="sm" className="h-9 rounded-lg flex-1" onClick={() => saveLinkName(p)} disabled={savingLink || !!editLinkErr}>Save</Button>
                        <Button size="sm" variant="outline" className="h-9 rounded-lg" onClick={() => setEditLinkId(null)}>Cancel</Button>
                      </div>
                    </div>
                  )}

                  {editDiscountId === p.id && (
                    <div className="space-y-2">
                      <div className="flex gap-2">
                        <select value={editDtype} onChange={(e) => setEditDtype(e.target.value)} aria-label="Discount type"
                          className="h-9 px-2 rounded-lg bg-secondary/50 border border-border text-xs flex-shrink-0">
                          <option value="none">No discount</option>
                          <option value="percent">% off</option>
                          <option value="flat">Flat off</option>
                        </select>
                        <Input type="number" placeholder={editDtype === "percent" ? "e.g. 15" : editDtype === "flat" ? `e.g. 5.00 (${sym})` : ""}
                          value={editDvalue} onChange={(e) => setEditDvalue(e.target.value)} disabled={editDtype === "none"} className="h-9 flex-1" />
                        <Input type="number" placeholder="Max (0=∞)" value={editDmax} onChange={(e) => setEditDmax(e.target.value)}
                          disabled={editDtype === "none"} className="h-9 w-24" />
                      </div>
                      <div className="flex gap-2">
                        <Button size="sm" className="h-9 rounded-lg flex-1" onClick={() => saveDiscount(p)}>Save</Button>
                        <Button size="sm" variant="outline" className="h-9 rounded-lg" onClick={() => setEditDiscountId(null)}>Cancel</Button>
                      </div>
                    </div>
                  )}

                  <div className="grid grid-cols-2 gap-2 text-[13px]">
                    <button onClick={() => startEditLink(p)} className="h-10 rounded-xl bg-secondary/60 hover:bg-secondary flex items-center justify-center gap-1.5">
                      <Pencil className="w-3.5 h-3.5" /> {shortLinksOff
                        ? (p.link_name ? "Edit link name" : "Set link name")
                        : (p.link_name ? "Edit short link" : "Set short link")}
                    </button>
                    <button onClick={() => startEditDiscount(p)} className="h-10 rounded-xl bg-secondary/60 hover:bg-secondary">
                      {label ? "Edit discount" : "Add discount"}
                    </button>
                    {!p.email && (
                      <button onClick={() => { setEditEmailId(p.id); setEditEmail(""); setEditEmailErr(""); }}
                        className="h-10 rounded-xl bg-secondary/60 hover:bg-secondary">
                        Add email
                      </button>
                    )}
                    <Link to={`/promoter/${p.tracking_code}`} className="h-10 rounded-xl bg-secondary/60 hover:bg-secondary flex items-center justify-center gap-1.5">
                      <ExternalLink className="w-3.5 h-3.5" /> Their dashboard
                    </Link>
                    <button onClick={() => toggleStatus(p)} className="h-10 rounded-xl bg-secondary/60 hover:bg-secondary flex items-center justify-center gap-1.5">
                      {p.status === "active" ? <><Pause className="w-3.5 h-3.5" /> Pause link</> : <><Play className="w-3.5 h-3.5" /> Turn back on</>}
                    </button>
                    <button
                      onClick={() => { if (window.confirm(`Remove ${p.name}? Their link stops working and their numbers are deleted.`)) removePromoter(p); }}
                      className="h-10 rounded-xl bg-destructive/10 text-destructive hover:bg-destructive/20 flex items-center justify-center gap-1.5"
                    >
                      <Trash2 className="w-3.5 h-3.5" /> Remove
                    </button>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* Rarely changed: the domain the tracking links use */}
      <details className="mt-6 rounded-2xl bg-secondary/20 border border-border/60 px-4 py-3 text-sm">
        <summary className="text-muted-foreground cursor-pointer select-none">Link settings</summary>
        <p className="text-[10px] text-muted-foreground uppercase tracking-wider mt-3 mb-1.5">Link domain</p>
        <div className="flex gap-2">
          <Input value={domainInput} onChange={(e) => setDomainInput(e.target.value)} placeholder="yourdomain.com" className="h-10" />
          <Button size="sm" className="h-10 rounded-xl flex-shrink-0" onClick={saveDomain}>Save</Button>
        </div>
        <p className="text-[10px] text-muted-foreground mt-1.5 leading-relaxed">Tracking links use this domain. Set it to your live domain so guests land on the real app, and open it if installed.</p>
      </details>
    </div>
  );
}
