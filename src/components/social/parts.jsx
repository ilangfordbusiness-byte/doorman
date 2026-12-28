import { Link } from "react-router-dom";
import Avatar from "@/components/Avatar";
import { coverStyleFor } from "@/lib/eventCover";
import { time12 } from "@/lib/eventDates";
import { formatMoney } from "@/lib/money";
import { friendsLine, mayKnowLine, shortDate, daysFromToday } from "@/lib/social";

// Pieces shared by the Discover and Activity pages.

export const GRAD_BTN = "bg-[linear-gradient(120deg,hsl(270_90%_65%),hsl(300_85%_62%)_60%,hsl(320_90%_62%))] text-white";
export const CARD = "rounded-[20px] bg-card/80 border border-border";
// A list of EventRows given `tile`: one column on a phone, a grid of poster
// tiles on a computer (lg and wider).
export const TILE_GRID = "space-y-2.5 lg:space-y-0 lg:grid lg:grid-cols-3 xl:grid-cols-4 lg:gap-5";
const FACE_BG = "bg-[linear-gradient(140deg,hsl(270_70%_45%),hsl(320_70%_45%))]";

// The page title row: big heading, a line under it, icon buttons on the right.
export function PageHeader({ title, sub, children = null }) {
  return (
    <div className="flex items-end justify-between gap-3 pt-4">
      <div className="min-w-0">
        <h1 className="font-heading font-bold text-[30px] leading-none tracking-tight lg:text-[44px] lg:tracking-[-0.03em]">{title}</h1>
        {sub ? <p className="text-[13px] text-muted-foreground mt-2 truncate lg:text-[15px] lg:mt-3">{sub}</p> : null}
      </div>
      {children ? <div className="flex gap-2 shrink-0">{children}</div> : null}
    </div>
  );
}

export function IconButton({ label, onClick, children }) {
  return (
    <button type="button" onClick={onClick} aria-label={label}
      className="w-[42px] h-[42px] rounded-full grid place-items-center bg-secondary/80 border border-border active:scale-95 transition-transform">
      {children}
    </button>
  );
}

// Three equal tabs in a pill; the white marker slides to the active one.
// tabs: [{ id, label, badge?, count? }]. badge is a coloured number (things to
// act on); count is a quiet number (how many).
export function SegTabs({ tabs, value, onChange, className = "" }) {
  const index = Math.max(0, tabs.findIndex((t) => t.id === value));
  return (
    <div role="tablist" className={`relative grid p-1 rounded-full bg-[hsl(240_12%_8%/0.9)] border border-border ${className}`}
      style={{ gridTemplateColumns: `repeat(${tabs.length}, minmax(0, 1fr))` }}>
      <span aria-hidden className="absolute top-1 bottom-1 left-1 rounded-full bg-white transition-transform duration-300 [transition-timing-function:cubic-bezier(.3,1.2,.5,1)] motion-reduce:transition-none"
        style={{ width: `calc((100% - 8px) / ${tabs.length})`, transform: `translateX(${index * 100}%)` }} />
      {tabs.map((t) => {
        const on = t.id === value;
        return (
          <button key={t.id} type="button" role="tab" aria-selected={on} onClick={() => onChange(t.id)}
            className={`relative z-10 h-9 rounded-full text-[13px] font-semibold inline-flex items-center justify-center gap-1.5 transition-colors ${on ? "text-[#0b0b10]" : "text-[hsl(240_10%_70%)]"}`}>
            {t.label}
            {t.badge > 0 && (
              <span className={`min-w-[18px] h-[18px] px-[5px] rounded-full text-[10.5px] font-bold inline-grid place-items-center ${GRAD_BTN}`}>
                {t.badge > 99 ? "99+" : t.badge}
              </span>
            )}
            {!t.badge && t.count > 0 && <span className="text-[11.5px] font-semibold opacity-55">{t.count}</span>}
          </button>
        );
      })}
    </div>
  );
}

export function SectionHead({ title, count = null, aside = null }) {
  return (
    <div className="flex items-baseline justify-between gap-3 mb-3">
      <h2 className="font-heading font-bold text-[19px] tracking-tight flex items-center gap-2">
        {title}
        {count > 0 && (
          <span className={`min-w-[20px] h-5 px-1.5 rounded-full text-[11px] font-bold inline-grid place-items-center ${GRAD_BTN}`}>{count}</span>
        )}
      </h2>
      {aside}
    </div>
  );
}

// Overlapping faces. people: [{ name, picture }].
export function Faces({ people, max = 3, size = "sm" }) {
  if (!people?.length) return null;
  const box = size === "lg" ? "w-[30px] h-[30px]" : "w-[19px] h-[19px]";
  const text = size === "lg" ? "text-[11px]" : "text-[8px]";
  const overlap = size === "lg" ? "-ml-2" : "-ml-1.5";
  return (
    <div className="flex shrink-0">
      {people.slice(0, max).map((p, i) => (
        <Avatar key={p.email || p.name || i} src={p.picture} name={p.name || "?"} email={p.email} size={box}
          textClass={`${text} font-bold text-white`}
          className={`border-2 border-card ${FACE_BG} ${i ? overlap : ""}`} />
      ))}
    </div>
  );
}

// An event's poster: the uploaded image, a preset cover, or a plain gradient.
export function Poster({ event, className = "", children = null }) {
  const style = coverStyleFor(event?.cover_image);
  const img = event?.cover_image && !event.cover_image.startsWith("__cover__") ? event.cover_image : null;
  return (
    <div className={`relative overflow-hidden bg-gradient-to-br from-violet-700 to-slate-900 ${className}`} style={style || undefined}>
      {img && <img src={img} alt="" loading="lazy" className="absolute inset-0 w-full h-full object-cover" />}
      {children}
    </div>
  );
}

// "from £12", "Free", "Sold out", or null when there is nothing to say.
export function priceLabel(item) {
  const event = item?.event;
  if (!event) return null;
  if (!event.is_paid) return "Free";
  if (item.soldOut) return "Sold out";
  if (item.fromPriceMinor != null) return `from ${formatMoney(item.fromPriceMinor, event.currency).replace(/\.00$/, "")}`;
  return null;
}

// "TONIGHT · 10PM" / "SAT 19 DEC · 10:30PM".
export function whenLine(event) {
  const day = daysFromToday(event?.date) === 0 ? "Tonight" : shortDate(event?.date);
  const t = time12(event?.start_time);
  return [day, t].filter(Boolean).join(" · ");
}

// One night as a row: poster, date, name, venue, who's going, price.
// item: a get_discover_feed entry ({ event, friends, mayKnow, ... }).
// tile: on a computer (lg) the row turns into a poster tile, for lists laid
// out with TILE_GRID. Phones always get the row.
export function EventRow({ item, tag = null, showPrice = true, className = "", tile = false }) {
  const e = item.event;
  const tonight = daysFromToday(e.date) === 0;
  const price = showPrice ? priceLabel(item) : null;
  const friends = item.friends || [];
  const mayKnow = item.mayKnow || [];
  return (
    <Link to={`/event/${e.id}`}
      className={`flex gap-3.5 p-2.5 ${CARD} bg-[hsl(240_15%_5%/0.85)] active:scale-[0.99] transition-[transform,box-shadow,border-color] duration-300 ${
        tile ? "lg:flex-col lg:gap-0 lg:p-0 lg:overflow-hidden lg:rounded-[24px] lg:hover:-translate-y-1 lg:hover:border-[hsl(270_90%_65%/0.45)] lg:hover:shadow-[0_24px_60px_-24px_hsl(270_90%_60%/0.65)]" : ""} ${className}`}>
      <Poster event={e} className={`w-24 h-[120px] rounded-[13px] shrink-0 border border-white/10 ${tile ? "lg:w-full lg:h-auto lg:aspect-[4/5] lg:rounded-none lg:border-0 lg:border-b" : ""}`}>
        {tag && (
          <span className={`absolute left-1.5 right-1.5 bottom-1.5 text-center text-[9.5px] font-bold py-[3px] rounded-full ${
            tag === "Your ticket" || tag === "Checked in" ? "bg-[hsl(160_70%_45%)] text-[#03110b]" : "bg-black/70 text-white border border-white/15 backdrop-blur"}`}>
            {tag}
          </span>
        )}
      </Poster>
      <div className={`flex-1 min-w-0 flex flex-col pt-0.5 pr-0.5 ${tile ? "lg:p-4 lg:pt-3.5" : ""}`}>
        <span className={`text-[11px] font-bold tracking-[0.08em] uppercase ${tonight ? "text-[hsl(160_70%_55%)]" : "text-[hsl(270_90%_78%)]"}`}>
          {whenLine(e)}
        </span>
        <h3 className={`text-[15.5px] font-bold leading-tight mt-1 line-clamp-2 break-words ${tile ? "lg:text-[18px] lg:font-heading" : ""}`}>{e.title}</h3>
        {e.venue_name && <span className="text-[12.5px] text-muted-foreground mt-0.5 truncate">{e.venue_name}</span>}
        {(friends.length > 0 || mayKnow.length > 0) && (
          <div className="flex flex-col gap-1 mt-2">
            {friends.length > 0 && (
              <div className="flex items-center gap-1.5 text-[11.5px] font-semibold text-[hsl(240_10%_85%)] min-w-0">
                <Faces people={friends} /><span className="truncate">{friendsLine(friends)}</span>
              </div>
            )}
            {mayKnow.length > 0 && (
              <div className="flex items-center gap-1.5 text-[11.5px] font-semibold text-[hsl(270_90%_78%)] min-w-0">
                <Faces people={mayKnow} /><span className="truncate">{mayKnowLine(mayKnow.length)}</span>
              </div>
            )}
          </div>
        )}
        {price && (
          <div className="mt-auto pt-2 flex justify-end">
            <span className={`text-[11.5px] font-bold px-2.5 py-1 rounded-full ${
              price === "Free" ? "bg-[hsl(160_70%_50%)] text-[#03110b]"
                : price === "Sold out" ? "bg-secondary text-muted-foreground border border-border"
                  : "bg-white text-[#0b0b10]"}`}>
              {price}
            </span>
          </div>
        )}
      </div>
    </Link>
  );
}

// A one-line note in a card, with an optional action on the right.
export function SlimNote({ icon: Icon, text, action = null, onAction = undefined, to = undefined }) {
  const btn = "text-[13px] font-semibold text-[hsl(270_90%_75%)] whitespace-nowrap";
  return (
    <div className={`flex items-center gap-2.5 px-3.5 py-3 ${CARD} text-[13px] text-[hsl(240_10%_75%)]`}>
      {Icon && <Icon className="w-4 h-4 text-muted-foreground shrink-0" />}
      <span className="flex-1 min-w-0">{text}</span>
      {action && (to ? <Link to={to} className={btn}>{action}</Link> : <button type="button" onClick={onAction} className={btn}>{action}</button>)}
    </div>
  );
}

// A centred card for empty states: ring icon, title, text, buttons.
export function HeroCard({ icon: Icon, title, text, children = null }) {
  return (
    <div className="mt-4 lg:max-w-2xl rounded-[24px] border border-border p-6 text-center bg-[radial-gradient(circle_at_50%_0%,hsl(270_90%_65%/0.18),transparent_70%),hsl(240_15%_5%/0.85)]">
      <div className="w-[74px] h-[74px] mx-auto rounded-full p-[3px] bg-[conic-gradient(from_200deg,hsl(270_90%_65%),hsl(320_90%_62%),hsl(190_90%_60%),hsl(270_90%_65%))]">
        <div className="w-full h-full rounded-full bg-[hsl(240_15%_5%)] grid place-items-center text-[hsl(270_90%_80%)]">
          <Icon className="w-7 h-7" />
        </div>
      </div>
      <p className="font-heading font-bold text-[19px] mt-4 leading-tight">{title}</p>
      <p className="text-[13.5px] text-muted-foreground mt-2 leading-relaxed max-w-[300px] mx-auto">{text}</p>
      {children && <div className="flex flex-wrap gap-2 justify-center mt-4">{children}</div>}
    </div>
  );
}

export function GradButton({ children, onClick = undefined, to = undefined, className = "" }) {
  const cls = `inline-flex items-center justify-center gap-2 h-11 px-5 rounded-2xl font-semibold text-[14px] active:scale-[0.98] transition-transform ${GRAD_BTN} ${className}`;
  return to ? <Link to={to} className={cls}>{children}</Link> : <button type="button" onClick={onClick} className={cls}>{children}</button>;
}

export function DarkButton({ children, onClick = undefined, to = undefined, className = "" }) {
  const cls = `inline-flex items-center justify-center gap-2 h-11 px-5 rounded-2xl font-semibold text-[14px] bg-secondary border border-border active:scale-[0.98] transition-transform ${className}`;
  return to ? <Link to={to} className={cls}>{children}</Link> : <button type="button" onClick={onClick} className={cls}>{children}</button>;
}
