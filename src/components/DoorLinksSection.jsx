import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import moment from "moment";
import { QRCodeSVG } from "qrcode.react";
import { Check, Copy, Plus, QrCode, Share2, X } from "lucide-react";
import { api } from "@/api/data";
import { Button } from "@/components/ui/button";
import { useToast } from "@/components/ui/use-toast";
import { appBaseUrl } from "@/lib/appUrl";
import { shareUrl } from "@/lib/native";

// Scanner links in the Team section of the host's event page. A link opens the
// door scanner for this one event for someone with no account: the host names
// it ("Front door - Sam"), shows its QR or shares it, and can turn it off at
// any time. The server makes and checks the links (edge function doorLinks);
// only the event's managers get this list.
//
// The token is in the URL fragment so it never reaches a server log, and the
// base is appBaseUrl(): in the iOS app that is the public site, never
// capacitor://localhost.
const scannerUrl = (token) => `${appBaseUrl()}/scan#${token}`;

export default function DoorLinksSection({ event }) {
  const { toast } = useToast();
  const [links, setLinks] = useState(null); // null while loading
  const [failed, setFailed] = useState(false);
  const [label, setLabel] = useState("");
  const [adding, setAdding] = useState(false);
  const [open, setOpen] = useState(null); // the link whose QR is shown
  const [confirmId, setConfirmId] = useState(null); // the link being turned off
  const [revokingId, setRevokingId] = useState(null);

  const load = useCallback(() => {
    api.doorLinks.list(event.id)
      .then((rows) => { setLinks(rows); setFailed(false); })
      .catch(() => setFailed(true));
  }, [event.id]);

  useEffect(() => {
    load();
    // "Last used" and the counts change while the host's phone is in a pocket.
    const onVisible = () => { if (document.visibilityState === "visible") load(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [load]);

  async function add() {
    const name = label.trim();
    if (!name || adding) return;
    setAdding(true);
    try {
      const link = await api.doorLinks.create(event.id, name);
      setLinks((rows) => [...(rows || []), link]);
      setLabel("");
      setOpen(link);
    } catch (e) {
      toast({ title: "Couldn't make the link", description: e?.message, variant: "destructive" });
    }
    setAdding(false);
  }

  async function revoke(id) {
    setRevokingId(id);
    try {
      const link = await api.doorLinks.revoke(id);
      setLinks((rows) => (rows || []).map((l) => (l.id === id ? { ...l, ...link, checked_in_count: l.checked_in_count } : l)));
      toast({ title: "Scanner link turned off" });
      load(); // fresh "last used" and check-in counts for every link
    } catch (e) {
      toast({ title: "Couldn't turn the link off", description: e?.message, variant: "destructive" });
    }
    setRevokingId(null);
    setConfirmId(null);
  }

  const rows = links || [];

  return (
    <div>
      <p className="text-sm font-semibold">Scanner links</p>
      <p className="text-xs text-muted-foreground">
        Let someone scan tickets for this event with no account. Each link works for this event only.
      </p>

      {failed && links === null && (
        <button type="button" onClick={load} className="mt-3 text-xs text-muted-foreground underline">
          Couldn't load the links. Tap to try again.
        </button>
      )}

      {rows.length > 0 && (
        <div className="mt-3 space-y-2">
          {rows.map((l) => {
            const live = l.state === "ok";
            const used = l.last_used_at ? `Last used ${moment(l.last_used_at).fromNow()}` : "Not used yet";
            const count = l.checked_in_count > 0 ? ` · ${l.checked_in_count} checked in` : "";
            const off = l.state === "revoked" ? "Turned off" : l.state === "cancelled" ? "Event cancelled" : "Ended";
            return (
              <div key={l.id} className={`rounded-xl bg-background/50 px-3 py-2 ${live ? "" : "opacity-60"}`}>
                <div className="flex items-center gap-2">
                  <div className="flex-1 min-w-0">
                    <p className="text-[13px] font-medium truncate">{l.label}</p>
                    <p className="text-[10px] text-muted-foreground truncate">
                      {live ? `${used}${count}` : `${off}${count}`}
                    </p>
                  </div>
                  {live && confirmId !== l.id && (
                    <>
                      <button type="button" onClick={() => setOpen(l)} aria-label={`Show the link ${l.label}`}
                        className="h-9 px-2.5 rounded-lg bg-emerald-500/15 text-emerald-200 text-xs font-semibold flex items-center gap-1.5">
                        <QrCode className="w-4 h-4" /> Show
                      </button>
                      <button type="button" onClick={() => setConfirmId(l.id)} aria-label={`Turn off the link ${l.label}`}
                        className="h-9 w-9 -mr-1.5 grid place-items-center rounded-lg text-muted-foreground hover:text-destructive"><X className="w-4 h-4" /></button>
                    </>
                  )}
                </div>
                {live && confirmId === l.id && (
                  <div className="mt-2 flex items-center gap-2">
                    <p className="flex-1 min-w-0 text-xs text-muted-foreground">Turn this link off? It stops working at once.</p>
                    <Button size="sm" variant="ghost" className="h-8 rounded-lg" onClick={() => setConfirmId(null)} disabled={revokingId === l.id}>
                      Keep
                    </Button>
                    <Button size="sm" variant="destructive" className="h-8 rounded-lg" onClick={() => revoke(l.id)} disabled={revokingId === l.id}>
                      {revokingId === l.id ? "..." : "Turn off"}
                    </Button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      <div className="mt-3 flex gap-2">
        <input
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") add(); }}
          maxLength={60}
          placeholder="Name a link, e.g. Front door - Sam"
          aria-label="Name for a new scanner link"
          className="w-full min-w-0 h-11 px-3 text-sm bg-background/50 border border-border rounded-xl text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
        />
        <Button size="icon" className="h-11 w-11 rounded-xl flex-shrink-0" onClick={add} disabled={adding || !label.trim()} aria-label="Add scanner link">
          <Plus className="w-4 h-4" />
        </Button>
      </div>

      {open && <DoorLinkSheet link={open} event={event} onClose={() => setOpen(null)} />}
    </div>
  );
}

// The link as a QR to show on the host's phone, with copy and share.
// Results show in the sheet, not as toasts: a toast opens at the top of a phone
// screen, over the close button.
function DoorLinkSheet({ link, event, onClose }) {
  const [copied, setCopied] = useState(false);
  // The clipboard was refused (some in-app browsers): show the link to copy by hand.
  const [showUrl, setShowUrl] = useState(false);
  const url = scannerUrl(link.token);

  function flashCopied() {
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
      flashCopied();
    } catch {
      setShowUrl(true);
    }
  }

  async function share() {
    // Native share sheet in the iOS app, Web Share API elsewhere, clipboard
    // as the last resort (see shareUrl).
    const result = await shareUrl({
      title: `Door scanner — ${event.title}`,
      text: `Scan tickets for ${event.title} (${link.label})`,
      url,
    });
    if (result === "copied") flashCopied();
    if (result === "failed") setShowUrl(true);
  }

  // On <body> and above the bottom navigation (z-50), so the sheet covers the page.
  return createPortal(
    <div className="fixed inset-0 z-[60] bg-background/95 backdrop-blur flex flex-col items-center justify-center px-4 overflow-y-auto">
      <button type="button" onClick={onClose} aria-label="Close scanner link"
        className="absolute top-[calc(env(safe-area-inset-top)+1rem)] right-4 w-10 h-10 rounded-full bg-secondary flex items-center justify-center">
        <X className="w-5 h-5" />
      </button>

      <div className="bg-card rounded-3xl border border-border p-5 w-full max-w-sm text-center">
        <div className="inline-flex items-center gap-1.5 bg-emerald-500/10 text-emerald-300 text-[10px] font-mono uppercase tracking-widest px-2 py-1 rounded-full border border-emerald-500/20 mb-3">
          <QrCode className="w-3 h-3" /> Scanner link
        </div>
        <h2 className="font-heading font-bold text-lg leading-tight break-words">{link.label}</h2>
        <p className="text-sm text-muted-foreground mb-4 truncate">{event.title}</p>

        <div className="w-48 h-48 max-w-full bg-white rounded-2xl p-3 mx-auto mb-3">
          <QRCodeSVG value={url} size={200} level="M" bgColor="#FFFFFF" fgColor="#000000"
            className="w-full h-full" role="img" aria-label="Scanner link QR code" />
        </div>
        <p className="text-[11px] text-muted-foreground mb-4">
          Scan this with the phone camera of the person on the door. Anyone who has this link can check guests in
          for this event, so share it only with them. You can turn it off at any time.
        </p>

        {showUrl && (
          <p className="mb-4 rounded-xl bg-background/60 border border-border px-3 py-2 text-[11px] text-left break-all select-all">
            {url}
          </p>
        )}

        <div className="flex gap-2">
          <Button variant="outline" className="flex-1 h-11 rounded-xl gap-1.5" onClick={copy}>
            {copied ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />} {copied ? "Copied" : "Copy link"}
          </Button>
          <Button className="flex-1 h-11 rounded-xl gap-1.5" onClick={share}>
            <Share2 className="w-4 h-4" /> Share
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
