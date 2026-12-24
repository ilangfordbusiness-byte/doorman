import { useEffect, useState } from "react";
import { Loader2, Search } from "lucide-react";
import { api } from "@/api/data";
import { cn } from "@/lib/utils";
import { Input } from "@/components/ui/input";
import Avatar from "@/components/Avatar";

// Add people who have an account: your friends until you type, then everyone
// on DoorMan by name or Instagram. People with the same name are told apart by
// photo, handle and city.
//   onList(email)  already on the guestlist (the caller compares ignoring case)
//   busy(email)    being added now
//   onAdd({ name, email, picture })
export default function AddPeople({ friends, myEmail, onList, busy, onAdd, onAddByEmail }) {
  const [query, setQuery] = useState("");
  // The answer to one query; results of another query are never shown.
  const [found, setFound] = useState({ q: "", people: [], failed: false });
  const q = query.trim();
  const searching = q.length >= 2;

  useEffect(() => {
    if (q.length < 2) return;
    let stale = false;
    const t = setTimeout(async () => {
      try {
        const people = await api.auth.searchProfiles(q);
        if (!stale) setFound({ q, people, failed: false });
      } catch {
        if (!stale) setFound({ q, people: [], failed: true });
      }
    }, 300);
    return () => { stale = true; clearTimeout(t); };
  }, [q]);

  const ready = !searching || found.q === q;
  const same = (a, b) => (a || "").toLowerCase() === (b || "").toLowerCase();
  const people = searching
    ? (ready ? found.people : [])
      .filter((p) => p.email && !same(p.email, myEmail))
      .map((p) => ({
        email: p.email, name: p.full_name, picture: p.profile_picture,
        detail: [p.instagram && `@${p.instagram.replace(/^@/, "")}`, p.location, friends.some((f) => same(f.email, p.email)) && "Friend"].filter(Boolean).join(" · "),
      }))
    : friends.map((f) => ({ ...f, detail: "" }));

  return (
    <div>
      <div className="relative">
        <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
        <Input value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search everyone on DoorMan"
          placeholder="Search by name or Instagram" autoCapitalize="words" autoCorrect="off"
          className="pl-10 bg-secondary/50 border-border h-12 rounded-xl" />
      </div>
      {!searching && friends.length > 0 && <p className="text-xs text-muted-foreground px-1 mt-4 mb-1">Your friends</p>}
      <div className="mt-2 space-y-1">
        {people.map((p) => {
          const added = onList(p.email);
          const adding = busy(p.email);
          return (
            <div key={p.email} className="flex items-center gap-3 px-1 py-1.5">
              <Avatar src={p.picture} name={p.name || "Guest"} email={p.email} size="w-9 h-9" textClass="text-xs" />
              <div className="flex-1 min-w-0">
                <p className="text-sm font-medium truncate">{p.name || "No name"}</p>
                {p.detail && <p className="text-xs text-muted-foreground truncate">{p.detail}</p>}
              </div>
              <button type="button" onClick={() => onAdd(p)} disabled={added || adding} aria-label={added ? `${p.name} is on the list` : `Add ${p.name}`}
                className={cn("h-9 px-3.5 rounded-full text-xs font-semibold shrink-0", added || adding ? "bg-secondary text-muted-foreground" : "bg-primary text-primary-foreground")}>
                {added ? "Added" : adding ? "Adding…" : "Add"}
              </button>
            </div>
          );
        })}
      </div>
      {!ready && <Loader2 className="w-5 h-5 animate-spin text-muted-foreground mx-auto my-6" aria-label="Searching" />}
      {ready && people.length === 0 && (
        <p className="text-sm text-muted-foreground text-center py-6">
          {!searching ? "Search for anyone with a DoorMan account." : found.failed ? "The search didn't work. Try again." : `No account found for “${q}”.`}{" "}
          {searching && <button type="button" onClick={() => onAddByEmail(q)} className="text-primary font-medium">Add by email</button>}
        </p>
      )}
    </div>
  );
}
