import { useState } from "react";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { Users, Ticket, Moon, MapPin, UserPlus, X, Loader2 } from "lucide-react";
import { api } from "@/api/data";
import Avatar from "@/components/Avatar";
import { useToast } from "@/components/ui/use-toast";
import { reasonText, firstName } from "@/lib/social";
import { Link } from "react-router-dom";
import { CARD, GRAD_BTN, SectionHead } from "./parts";

const PAGE = 10;
const ICON = { mutual: Users, going: Ticket, night: Moon, city: MapPin };
const FILTERS = [
  { id: "mutual", label: "Mutual friends" },
  { id: "going", label: "Same next night" },
  { id: "night", label: "Same nights" },
  { id: "city", label: "Near you" },
];

// People you may know (get_friend_suggestions), ten at a time.
// limit: show only the first `limit` people, with no filters, paging or hide
// (the short versions on Discover). sentSet: emails with a pending request.
// title: a heading over the list (with the total, or a See all link when
// seeAllTo is set). The whole section is left out when there is no one.
export default function PeopleYouMayKnow({ sentSet, onAdd, onOpen, busy = new Set(), limit = 0, onEmpty = null, title = null, seeAllTo = null, className = "" }) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [reason, setReason] = useState(null);
  const [sentLocal, setSentLocal] = useState(() => new Set());

  const query = useInfiniteQuery({
    queryKey: ["friendSuggestions", reason],
    queryFn: async ({ pageParam = 0 }) => {
      const res = await api.functions.invoke("getFriendSuggestions", { offset: pageParam, limit: limit || PAGE, reason });
      return res.data;
    },
    initialPageParam: 0,
    // The next page starts after the people still loaded, so hiding someone
    // (who then drops out on the server too) never skips the next person.
    getNextPageParam: (last, all) => (last?.hasMore ? all.reduce((n, p) => n + (p?.items?.length ?? 0), 0) : undefined),
    staleTime: 5 * 60 * 1000,
  });

  const pages = query.data?.pages ?? [];
  const people = pages.flatMap((p) => p?.items ?? []);
  const total = pages[0]?.total ?? 0;
  const counts = pages[0]?.counts ?? {};
  const filters = FILTERS.filter((f) => (counts[f.id] ?? 0) > 0);
  const shown = limit ? people.slice(0, limit) : people;

  // Drop someone from every cached page (all filters) at once.
  function dropEverywhere(id) {
    queryClient.setQueriesData({ queryKey: ["friendSuggestions"] }, (old) => old && {
      ...old,
      pages: old.pages.map((p) => p && { ...p, items: (p.items ?? []).filter((u) => u.id !== id), total: Math.max(0, (p.total ?? 1) - 1) }),
    });
  }

  async function hide(u) {
    dropEverywhere(u.id);
    try {
      await api.social.hideSuggestion(u.id);
      queryClient.invalidateQueries({ queryKey: ["discoverFeed"] });
      const shown = toast({
        title: `${firstName(u.full_name)} won't be suggested again`,
        action: (
          <button type="button" onClick={() => { shown.dismiss(); undo(u); }}
            className="h-8 px-3 shrink-0 rounded-md border border-border text-sm font-semibold hover:bg-secondary">
            Undo
          </button>
        ),
      });
    } catch {
      queryClient.invalidateQueries({ queryKey: ["friendSuggestions"] });
      toast({ title: "Couldn't hide them", variant: "destructive" });
    }
  }

  async function undo(u) {
    try {
      await api.social.unhideSuggestion(u.id);
    } finally {
      queryClient.invalidateQueries({ queryKey: ["friendSuggestions"] });
      queryClient.invalidateQueries({ queryKey: ["discoverFeed"] });
    }
  }

  async function add(u) {
    const ok = await onAdd?.(u);
    if (ok !== false) setSentLocal((s) => new Set(s).add(u.email));
  }

  const head = title ? (
    <SectionHead title={title} aside={seeAllTo
      ? <Link to={seeAllTo} className="text-[13px] font-semibold text-[hsl(270_90%_75%)]">See all</Link>
      : total > 0 ? <span className="text-[13px] text-muted-foreground">{total}</span> : null} />
  ) : null;

  if (query.isLoading) {
    return (
      <div className={className}>{head}<div className={`${CARD} overflow-hidden`} aria-label="Loading people you may know">
        {Array.from({ length: limit || 4 }).map((_, i) => (
          <div key={i} className="flex items-center gap-3 p-3 [&+&]:border-t [&+&]:border-[hsl(240_10%_12%)]">
            <div className="w-11 h-11 rounded-full bg-secondary animate-pulse motion-reduce:animate-none" />
            <div className="flex-1"><div className="h-3 w-28 rounded bg-secondary animate-pulse motion-reduce:animate-none" /><div className="h-2.5 w-36 mt-2 rounded bg-secondary animate-pulse motion-reduce:animate-none" /></div>
          </div>
        ))}
      </div></div>
    );
  }
  if (query.isError) {
    return (
      <div className={className}>{head}<div className={`${CARD} p-4 text-center`}>
        <p className="text-sm text-muted-foreground">Couldn't load suggestions.</p>
        <button type="button" onClick={() => query.refetch()} className="mt-2 text-sm font-semibold text-[hsl(270_90%_75%)]">Try again</button>
      </div></div>
    );
  }
  if (!shown.length && !reason) return onEmpty;

  return (
    <div className={className}>
      {head}
      {!limit && filters.length >= 2 && (
        <div className="flex gap-2 overflow-x-auto -mx-[18px] px-[18px] pb-0.5 mb-3 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {[{ id: null, label: "All" }, ...filters].map((f) => (
            <button key={f.id ?? "all"} type="button" onClick={() => setReason(f.id)}
              className={`shrink-0 h-[34px] px-3.5 rounded-full border text-[13px] font-semibold transition-colors ${
                reason === f.id ? "bg-white text-[#0b0b10] border-white" : "bg-[hsl(240_12%_9%/0.7)] border-border text-[hsl(240_10%_78%)]"}`}>
              {f.label}
            </button>
          ))}
        </div>
      )}
      <div className={`${CARD} overflow-hidden`}>
        {shown.map((u) => {
          const why = reasonText(u);
          const Icon = ICON[u.reason];
          const sent = sentSet?.has(u.email) || sentLocal.has(u.email);
          return (
            <div key={u.id} className="flex items-center gap-3 px-3 py-2.5 [&+&]:border-t [&+&]:border-[hsl(240_10%_12%)]">
              <button type="button" onClick={() => onOpen?.(u)} className="flex items-center gap-3 flex-1 min-w-0 text-left">
                <Avatar src={u.profile_picture} name={u.full_name} size="w-11 h-11" textClass="text-[15px] font-bold text-white"
                  className="bg-[linear-gradient(140deg,hsl(270_70%_45%),hsl(320_70%_45%))]" />
                <span className="flex-1 min-w-0">
                  <span className="block text-[14.5px] font-semibold truncate">{u.full_name}</span>
                  {why ? (
                    <span className="flex items-start gap-1 text-[12px] text-muted-foreground mt-0.5 leading-[1.3]">
                      {Icon && <Icon className="w-3 h-3 mt-[2px] shrink-0" />}
                      <span className="line-clamp-2">{why}</span>
                    </span>
                  ) : u.instagram ? (
                    <span className="block text-[12px] text-muted-foreground mt-0.5 truncate">@{String(u.instagram).replace(/^@/, "")}</span>
                  ) : null}
                </span>
              </button>
              {sent ? (
                <span className="h-[34px] px-3 rounded-xl text-[12.5px] font-semibold text-muted-foreground bg-secondary border border-border inline-flex items-center shrink-0">Requested</span>
              ) : (
                <button type="button" disabled={busy.has(u.email)} onClick={() => add(u)}
                  className={`h-[34px] px-3 rounded-xl text-[12.5px] font-semibold inline-flex items-center gap-1.5 shrink-0 disabled:opacity-60 active:scale-95 transition-transform ${GRAD_BTN}`}>
                  <UserPlus className="w-[13px] h-[13px]" /> Add
                </button>
              )}
              {!limit && (
                <button type="button" onClick={() => hide(u)} aria-label={`Hide ${firstName(u.full_name)}`}
                  className="w-8 h-8 -ml-1 grid place-items-center text-[hsl(240_8%_40%)] hover:text-foreground shrink-0">
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          );
        })}
        {!shown.length && (
          <p className="p-4 text-center text-[13px] text-muted-foreground">No one here right now.</p>
        )}
        {!limit && query.hasNextPage && (
          <button type="button" onClick={() => query.fetchNextPage()} disabled={query.isFetchingNextPage}
            className="w-full py-3.5 border-t border-[hsl(240_10%_12%)] text-[13px] font-semibold text-[hsl(270_90%_75%)] inline-flex items-center justify-center gap-2">
            {query.isFetchingNextPage ? <><Loader2 className="w-4 h-4 animate-spin" /> Loading</> : `Show ${Math.min(PAGE, total - people.length)} more`}
          </button>
        )}
      </div>
    </div>
  );
}
