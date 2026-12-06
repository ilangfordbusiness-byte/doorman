import { currencySymbol } from "@/lib/money";
import { useState, useEffect } from "react";
import { Link } from "react-router-dom";
import { api } from "@/api/data";
import { Megaphone, Copy, Check, ExternalLink, Ticket, MousePointerClick, Wallet } from "lucide-react";
import { getLinkDomain } from "@/lib/promoterRef";
import { withPreviewVersion } from "@/lib/appUrl";
import { displayUrl, isShortUrl, promoterShareUrl } from "@/lib/shortLinks";
import { useToast } from "@/components/ui/use-toast";
import CollapsibleSection from "@/components/CollapsibleSection";

// Promoter-facing summary shown in the Account tab. Matches promoter records
// to the logged-in user by the email the host entered when adding them.
export default function PromoterAccountSection({ email }) {
  const { toast } = useToast();
  const [promoters, setPromoters] = useState([]);
  const [events, setEvents] = useState({});
  const [loading, setLoading] = useState(true);
  const [copied, setCopied] = useState("");

  useEffect(() => {
    load();
    // The webhook updates this user's promoter rows (counters) on every sale, so
    // watching those rows — scoped to this email — is enough; no need for a
    // global TicketOrder subscription. Debounce so a burst coalesces.
    let t;
    const reload = () => { clearTimeout(t); t = setTimeout(load, 800); };
    const unsubP = api.entities.Promoter.subscribe(reload, `email=eq.${email}`);
    return () => {
      clearTimeout(t);
      if (typeof unsubP === "function") unsubP();
    };
  }, [email]);

  async function load() {
    try {
      // No email means no promoter rows of one's own. (A missing value would
      // otherwise be read as "email is null" and match promoters with none.)
      if (!email) {
        setPromoters([]);
        setLoading(false);
        return;
      }
      const proms = await api.entities.Promoter.filter({ email });
      const ids = [...new Set(proms.map((p) => p.event_id))];
      const evts = await Promise.all(
        ids.map((id) => api.entities.Event.filter({ id }).then((r) => r[0]).catch(() => null))
      );
      const map = {};
      evts.forEach((e) => { if (e) map[e.id] = e; });
      setPromoters(proms);
      setEvents(map);
    } catch {}
    setLoading(false);
  }

  function copyLink(p) {
    const ev = events[p.event_id];
    // Short link when the host set both names (kept clean, no ?v=); otherwise
    // the long ?ref= link exactly as before.
    const base = promoterShareUrl(getLinkDomain(), ev, p);
    const link = isShortUrl(base)
      ? base
      : withPreviewVersion(base, ev?.title, ev?.cover_image, ev?.description);
    navigator.clipboard.writeText(link);
    setCopied(p.id);
    toast({ title: "Tracking link copied!" });
    setTimeout(() => setCopied(""), 2000);
  }

  // Keep the section hidden until the first load resolves, then always show it
  // as a dropdown — collapsed with an explainer for non-promoters, expanded
  // with stats for promoters.
  if (loading) return null;

  return (
    <CollapsibleSection icon={Megaphone} title="Promoter" hasData={promoters.length > 0}>
      <div className="p-4">
        {!promoters.length ? (
          <p className="text-xs text-muted-foreground leading-relaxed">
            You haven't been added to an event as a promoter yet. Hosts add you as a
            promoter when they set up an event — your tracking link and earnings will
            show up here.
          </p>
        ) : (
        <div className="space-y-3">
          {promoters.map((p) => {
          const event = events[p.event_id];
          const cur = String(event?.currency || "gbp").toLowerCase();
          const sym = currencySymbol(cur);
          const link = promoterShareUrl(getLinkDomain(), event, p);
          return (
            <div key={p.id} className="bg-secondary/40 rounded-xl border border-border/50 p-3">
              <div className="flex items-start justify-between mb-2">
                <div className="min-w-0">
                  <p className="text-sm font-semibold truncate">{event?.title || "Event"}</p>
                  <p className="text-[11px] text-muted-foreground">
                    {p.commission_type === "flat"
                      ? `${sym}${Number(p.commission_value).toFixed(2)} / ticket`
                      : `${p.commission_value}% per ticket`}
                    {" · "}
                    <span className={p.status === "active" ? "text-emerald-400" : "text-muted-foreground"}>{p.status}</span>
                  </p>
                </div>
                <Link to={`/promoter/${p.tracking_code}`} className="text-muted-foreground hover:text-foreground flex-shrink-0" title="Full dashboard">
                  <ExternalLink className="w-3.5 h-3.5" />
                </Link>
              </div>

              <button
                onClick={() => copyLink(p)}
                className="w-full flex items-center gap-2 bg-secondary/50 border border-border rounded-lg px-3 py-2 text-xs text-left mb-2"
              >
                <span className={`font-mono text-muted-foreground flex-1 min-w-0 ${isShortUrl(link) ? "break-all" : "truncate"}`}>{displayUrl(link)}</span>
                {copied === p.id
                  ? <Check className="w-3.5 h-3.5 text-emerald-400 flex-shrink-0" />
                  : <Copy className="w-3.5 h-3.5 text-muted-foreground flex-shrink-0" />}
              </button>

              <div className="grid grid-cols-3 gap-2 text-center">
                <div className="bg-secondary/30 rounded-lg p-2">
                  <p className="text-sm font-bold flex items-center justify-center gap-1"><Ticket className="w-3 h-3" />{Number(p.tickets_sold || 0)}</p>
                  <p className="text-[9px] text-muted-foreground uppercase">Sold</p>
                </div>
                <div className="bg-secondary/30 rounded-lg p-2">
                  <p className="text-sm font-bold flex items-center justify-center gap-1"><MousePointerClick className="w-3 h-3" />{Number(p.clicks || 0)}</p>
                  <p className="text-[9px] text-muted-foreground uppercase">Clicks</p>
                </div>
                <div className="bg-secondary/30 rounded-lg p-2">
                  <p className="text-sm font-bold text-amber-400 flex items-center justify-center gap-1"><Wallet className="w-3 h-3" />{sym}{Number(p.commission_owed || 0).toFixed(2)}</p>
                  <p className="text-[9px] text-muted-foreground uppercase">Owed</p>
                </div>
              </div>
            </div>
          );
        })}
        </div>
        )}
      </div>
    </CollapsibleSection>
  );
}