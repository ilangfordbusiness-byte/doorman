import { useState, useEffect } from "react";
import { ArrowRight, Check, ExternalLink, Loader2, RotateCw, UserPlus, Wallet } from "lucide-react";
import { api } from "@/api/data";
import { isNative, openInAppBrowser, onBrowserFinished } from "@/lib/native";
import { getLinkDomain } from "@/lib/appUrl";
import { currencySymbol, isPayoutCountry } from "@/lib/money";
import { COUNTRIES, DEFAULT_COUNTRY, countryFromValue } from "@/lib/phone";
import { useToast } from "@/components/ui/use-toast";
import { useCurrentUser } from "@/hooks/useCurrentUser";
import { Drawer, DrawerContent, DrawerTitle, DrawerDescription } from "@/components/ui/drawer";

function inIframe() {
  try { return window.self !== window.top; } catch { return true; }
}

// The country to preselect: the host's phone country when Stripe can pay out
// there, otherwise the UK. Shared with the business panel.
export function defaultPayoutCountry(phone) {
  const fromPhone = countryFromValue(phone);
  return isPayoutCountry(fromPhone) ? fromPhone : DEFAULT_COUNTRY;
}

// Country of the Stripe account about to be created. Shared with the business
// panel; exported so both stay identical. Only countries Stripe can pay out to
// from our UK platform are listed (see isPayoutCountry).
export function CountryPicker({ value, onChange, disabled }) {
  return (
    <div className="flex items-center justify-between gap-3 bg-secondary/40 rounded-xl border border-border/50 px-3 py-2">
      <div className="min-w-0">
        <p className="text-xs font-semibold">Account country</p>
        <p className="text-[10px] text-muted-foreground leading-snug">Where your bank is: UK, Europe, US or Canada. Stripe can't change this later.</p>
      </div>
      <select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={disabled}
        aria-label="Stripe account country"
        className="h-9 shrink-0 max-w-[11rem] rounded-md border border-input bg-transparent px-2 text-sm"
      >
        {COUNTRIES.filter((c) => isPayoutCountry(c.code)).map((c) => (
          <option key={c.code} value={c.code}>{c.flag} {c.name}</option>
        ))}
      </select>
    </div>
  );
}

// iOS: Stripe's hosted pages open in a browser sheet that cannot return to the
// app's own origin, so they come back via /native/return on the public site.
function stripeReturnUrl() {
  return isNative()
    ? `${getLinkDomain()}/native/return?to=${encodeURIComponent("/profile")}`
    : undefined;
}

const GREEN_BTN = "w-full h-[50px] rounded-[15px] font-bold text-[15px] flex items-center justify-center gap-2 text-[#03110b] bg-[linear-gradient(120deg,hsl(155_75%_48%),hsl(170_80%_42%))] shadow-[0_10px_28px_-12px_hsl(155_80%_45%/0.9)] active:scale-[0.99] transition-transform disabled:opacity-60";
const DARK_BTN = "w-full h-[50px] rounded-[15px] font-semibold text-[15px] flex items-center justify-center gap-2 bg-secondary border border-border active:scale-[0.99] transition-transform disabled:opacity-60";

function StatusPill({ tone, children }) {
  const tones = {
    ok: "bg-[hsl(155_70%_45%/0.15)] text-[hsl(155_75%_60%)]",
    warn: "bg-[hsl(38_95%_55%/0.15)] text-[hsl(38_95%_65%)]",
    off: "bg-secondary text-muted-foreground",
  };
  return <span className={`ml-auto shrink-0 text-[11px] font-bold px-2.5 py-1 rounded-full ${tones[tone]}`}>{children}</span>;
}

// "£2,966.50": earnings can run into thousands, so group the digits.
const money = (major, code) =>
  `${currencySymbol(code)}${(Number(major) || 0).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// The earnings the payouts function reports. One currency: the total, split
// into money from your own events and from promoting. Several currencies (a
// host with events priced in GBP and EUR, say) can't be added up, so each role
// and currency gets its own tile.
function Balances({ balances }) {
  const shown = balances.filter((b) => Number(b.earned) > 0);
  if (!shown.length) return null;
  const currencies = [...new Set(shown.map((b) => String(b.currency).toLowerCase()))];
  if (currencies.length === 1) {
    const cur = currencies[0];
    const sum = (role) => shown.filter((b) => (b.role === "promoter") === (role === "promoter"))
      .reduce((t, b) => t + Number(b.earned), 0);
    const host = sum("host");
    const promoter = sum("promoter");
    return (
      <>
        <p className="mt-4 text-[11px] font-semibold tracking-[0.1em] uppercase text-muted-foreground">Total earned</p>
        <p className="font-heading font-bold text-[38px] leading-none tracking-[-0.03em] mt-1.5 text-[hsl(155_75%_60%)]">{money(host + promoter, cur)}</p>
        <div className="grid grid-cols-2 gap-2 mt-3.5">
          {[["From your events", host], ["From promoting", promoter]].map(([label, value]) => (
            <div key={label} className="rounded-[14px] bg-secondary/80 border border-border px-3 py-2.5 min-w-0">
              <p className="text-[11px] text-muted-foreground truncate">{label}</p>
              <p className="font-heading font-bold text-[17px] mt-0.5 truncate">{money(value, cur)}</p>
            </div>
          ))}
        </div>
      </>
    );
  }
  return (
    <div className="grid grid-cols-2 gap-2 mt-4">
      {shown.map((b) => (
        <div key={b.key} className="rounded-[14px] bg-secondary/80 border border-border px-3 py-2.5 min-w-0">
          <p className="text-[11px] text-muted-foreground truncate">
            {b.role === "promoter" ? "From promoting" : "From your events"} · {String(b.currency).toUpperCase()}
          </p>
          <p className="font-heading font-bold text-[17px] mt-0.5 text-[hsl(155_75%_60%)] truncate">{money(b.earned, b.currency)}</p>
        </div>
      ))}
    </div>
  );
}

// Payouts on the profile page: a large card in "Your tools" so nobody misses
// it. Three states from the stripeConnect "status" action: not set up (opens a
// sheet to pick the bank country and connect), set up but unfinished in Stripe,
// and active. The Stripe calls are the ones the old Payouts & Earnings section
// made; "Finish in Stripe" and "Payouts and bank details" both use
// dashboard_link, which gives Stripe's onboarding page while setup is unfinished.
export default function PayoutsCard({ className = "" }) {
  const { toast } = useToast();
  const { data: me } = useCurrentUser();
  const myPhone = /** @type {{ phone?: string } | undefined} */ (me)?.phone;
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [account, setAccount] = useState(null);
  const [balances, setBalances] = useState([]);
  const [connectError, setConnectError] = useState("");
  const [setupOpen, setSetupOpen] = useState(false);
  // Stripe fixes an account's country forever at creation, so the host picks
  // it (defaulting from their phone) rather than inheriting the platform's GB.
  const [country, setCountry] = useState(null);
  const accountCountry = country ?? defaultPayoutCountry(myPhone);

  async function load() {
    setLoading(true);
    setLoadFailed(false);
    try {
      const res = await api.functions.invoke("stripeConnect", { action: "status" });
      setAccount(res.data?.account || null);
      setBalances(res.data?.balances || []);
    } catch (e) {
      console.error("stripe status failed", e);
      setLoadFailed(true);
    }
    setLoading(false);
  }

  useEffect(() => { load(); }, []);
  // iOS: refresh the status once the Stripe sheet is dismissed.
  useEffect(() => onBrowserFinished(() => load()), []);

  async function handleConnect() {
    if (inIframe()) {
      toast({ title: "Open the published app", description: "Stripe onboarding only works on the published app, not in the preview.", variant: "destructive" });
      return;
    }
    setBusy(true);
    try {
      const res = await api.functions.invoke("stripeConnect", { action: "onboard", return_url: stripeReturnUrl(), country: accountCountry });
      if (res.data?.url) {
        setSetupOpen(false);
        await openInAppBrowser(res.data.url);
      } else if (res.data?.error) {
        throw new Error(res.data.error);
      }
    } catch (e) {
      const msg = String(e?.message || "");
      if (/Connect/i.test(msg)) setConnectError(msg);
      toast({ title: "Couldn't start Stripe onboarding", description: msg, variant: "destructive" });
    }
    setBusy(false);
  }

  async function handleDashboard() {
    if (inIframe()) {
      toast({ title: "Open the published app", description: "The Stripe dashboard only works on the published app.", variant: "destructive" });
      return;
    }
    setBusy(true);
    try {
      const res = await api.functions.invoke("stripeConnect", { action: "dashboard_link", return_url: stripeReturnUrl() });
      if (res.data?.url) await openInAppBrowser(res.data.url);
      else if (res.data?.error) throw new Error(res.data.error);
    } catch (e) {
      toast({ title: "Couldn't open Stripe", description: e?.message, variant: "destructive" });
    }
    setBusy(false);
  }

  const connected = !!account?.id;
  const active = !!account?.payouts_enabled;

  const header = (pill) => (
    <div className="flex items-center gap-2.5">
      <div className="w-[42px] h-[42px] rounded-[13px] grid place-items-center shrink-0 text-[#04130d] bg-[linear-gradient(140deg,hsl(155_75%_45%),hsl(175_80%_38%))]">
        <Wallet className="w-[21px] h-[21px]" strokeWidth={2.2} />
      </div>
      <div className="min-w-0">
        <p className="font-semibold text-[16.5px] leading-tight">Payouts</p>
        <p className="text-xs text-muted-foreground">Powered by Stripe</p>
      </div>
      {pill}
    </div>
  );

  let body;
  if (loading) {
    body = (
      <>
        {header(null)}
        <div className="flex items-center gap-2 text-sm text-muted-foreground mt-5 mb-1">
          <Loader2 className="w-4 h-4 animate-spin" /> Checking your payouts…
        </div>
      </>
    );
  } else if (loadFailed) {
    body = (
      <>
        {header(null)}
        <p className="text-[13px] text-muted-foreground mt-4">We couldn't check your payouts just now.</p>
        <button type="button" className={`${DARK_BTN} mt-4`} onClick={load}>
          <RotateCw className="w-4 h-4" /> Try again
        </button>
      </>
    );
  } else if (connected && active) {
    body = (
      <>
        {header(<StatusPill tone="ok">● Active</StatusPill>)}
        {balances.some((b) => Number(b.earned) > 0) ? (
          <Balances balances={balances} />
        ) : (
          <>
            <h3 className="font-heading font-bold text-[22px] leading-tight tracking-tight mt-4">Payouts are on</h3>
            <p className="text-[13px] text-[hsl(240_8%_68%)] mt-1.5 leading-[1.45]">Money from tickets you sell and from promoting is paid to your bank through Stripe.</p>
          </>
        )}
        <button type="button" className={`${DARK_BTN} mt-4`} disabled={busy} onClick={handleDashboard}>
          {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <ExternalLink className="w-4 h-4" />} Payouts and bank details
        </button>
      </>
    );
  } else if (connected) {
    body = (
      <>
        {header(<StatusPill tone="warn">Almost there</StatusPill>)}
        <h3 className="font-heading font-bold text-[22px] leading-tight tracking-tight mt-4">Finish setting up payouts</h3>
        <p className="text-[13px] text-[hsl(240_8%_68%)] mt-1.5 leading-[1.45]">Stripe needs a few more details before it can pay money into your bank.</p>
        <Balances balances={balances} />
        <button type="button" className={`${GREEN_BTN} mt-4 animate-pay-glow motion-reduce:animate-none`} disabled={busy} onClick={handleDashboard}>
          {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : null} Finish in Stripe {!busy && <ArrowRight className="w-[17px] h-[17px]" />}
        </button>
      </>
    );
  } else {
    body = (
      <>
        {header(<StatusPill tone="off">Not set up</StatusPill>)}
        <h3 className="font-heading font-bold text-[22px] leading-tight tracking-tight mt-4">Get paid for your nights</h3>
        <p className="text-[13px] text-[hsl(240_8%_68%)] mt-1.5 leading-[1.45]">
          Connect Stripe to receive money from tickets you sell and from promoting other people's events, straight to your bank.
        </p>
        <div className="flex flex-wrap gap-x-3.5 gap-y-1.5 mt-3 text-xs text-[hsl(240_10%_78%)]">
          <span className="inline-flex items-center gap-1.5"><Check className="w-[13px] h-[13px] text-[hsl(155_75%_55%)]" strokeWidth={2.5} />Paid to your bank</span>
          <span className="inline-flex items-center gap-1.5"><Check className="w-[13px] h-[13px] text-[hsl(155_75%_55%)]" strokeWidth={2.5} />Host and promoter money</span>
        </div>
        <Balances balances={balances} />
        <button type="button" className={`${GREEN_BTN} mt-4 animate-pay-glow motion-reduce:animate-none`} onClick={() => setSetupOpen(true)}>
          Set up payouts <ArrowRight className="w-[17px] h-[17px]" />
        </button>
      </>
    );
  }

  return (
    <div className={`rounded-[22px] p-[1.5px] bg-[linear-gradient(130deg,hsl(155_75%_45%),hsl(175_80%_45%/0.5)_45%,hsl(240_10%_18%))] ${className}`}>
      <div className="relative overflow-hidden rounded-[21px] p-[18px] [background:radial-gradient(circle_at_100%_0%,hsl(155_80%_40%/0.28),transparent_55%),radial-gradient(circle_at_0%_100%,hsl(180_80%_40%/0.12),transparent_50%),hsl(240_15%_5%)]">
        <span className="pointer-events-none absolute -right-[26px] -top-[26px] w-[120px] h-[120px] rounded-full border-[18px] border-[hsl(155_70%_50%/0.08)]" aria-hidden="true" />
        <div className="relative">{body}</div>
      </div>

      <Drawer open={setupOpen} onOpenChange={(o) => { if (!busy) setSetupOpen(o); }}>
        <DrawerContent className="bg-card border-border max-h-[92dvh]">
          <div className="overflow-y-auto px-[18px] pt-3 pb-[calc(env(safe-area-inset-bottom)+22px)] max-w-[430px] w-full mx-auto">
            <DrawerTitle className="font-heading font-bold text-xl">Set up payouts</DrawerTitle>
            <DrawerDescription className="text-[13px] text-muted-foreground mt-1.5 mb-4 leading-relaxed">
              Stripe checks who you are and pays your earnings into your bank. DoorMan never sees your bank details.
            </DrawerDescription>
            {connectError && (
              <div className="mb-3 p-3 rounded-lg border border-amber-500/30 bg-amber-500/10 text-amber-400 text-xs leading-relaxed">
                {connectError}
              </div>
            )}
            <CountryPicker value={accountCountry} onChange={setCountry} disabled={busy} />
            <button type="button" className={`${GREEN_BTN} mt-4`} disabled={busy} onClick={handleConnect}>
              {busy && <Loader2 className="w-4 h-4 animate-spin" />} I have a Stripe account: connect it
            </button>
            <button type="button" className={`${DARK_BTN} mt-2.5`} disabled={busy} onClick={() => openInAppBrowser("https://dashboard.stripe.com/register")}>
              <UserPlus className="w-4 h-4" /> Create a Stripe account
            </button>
            <p className="text-[11.5px] text-muted-foreground text-center mt-3 leading-relaxed">
              New to Stripe? Create an account first, then come back and connect it.
            </p>
          </div>
        </DrawerContent>
      </Drawer>
    </div>
  );
}
