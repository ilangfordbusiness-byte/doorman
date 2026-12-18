import { ChevronRight } from "lucide-react";

// One collapsible card on the event edit page: an icon, a title, a one-line
// summary of what is set, and the fields when open. `id` is the jump target
// for the chips at the top of the page.
export default function EditSection({ id, icon: Icon, title, summary, open, onToggle, children }) {
  return (
    <section id={id} className="rounded-2xl border border-border/60 bg-card/60 overflow-hidden scroll-mt-32">
      <button type="button" onClick={onToggle} aria-expanded={open}
        className="w-full flex items-center gap-3 px-4 py-3.5 text-left">
        <span className="w-9 h-9 rounded-xl bg-primary/15 text-primary flex items-center justify-center shrink-0">
          <Icon className="w-[18px] h-[18px]" />
        </span>
        <span className="flex-1 min-w-0">
          <span className="block font-heading font-semibold text-[15px]">{title}</span>
          {summary && <span className="block text-xs text-muted-foreground truncate">{summary}</span>}
        </span>
        <ChevronRight className={`w-4 h-4 text-muted-foreground shrink-0 transition-transform ${open ? "rotate-90" : ""}`} />
      </button>
      {open && <div className="px-4 pb-4 pt-4 space-y-4 border-t border-border/40">{children}</div>}
    </section>
  );
}

// A small field label used across the edit page.
export function FieldLabel({ htmlFor = undefined, children }) {
  return <label htmlFor={htmlFor} className="block text-[11px] font-medium text-muted-foreground mb-1.5">{children}</label>;
}

// Two or three options in one row (Names / Count / Hidden, I pay / Buyer pays).
export function Segmented({ value, onChange, options, name }) {
  return (
    <div role="radiogroup" aria-label={name}
      className="grid gap-1 p-1 rounded-xl bg-secondary/60 border border-border"
      style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }}>
      {options.map((o) => (
        <button key={o.v} type="button" role="radio" aria-checked={value === o.v} onClick={() => onChange(o.v)}
          className={`rounded-lg px-2 py-2 text-xs font-medium transition-colors ${value === o.v ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground"}`}>
          {o.l}
        </button>
      ))}
    </div>
  );
}
