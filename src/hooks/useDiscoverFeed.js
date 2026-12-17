import { useQuery } from "@tanstack/react-query";
import { api } from "@/api/data";
import { useCurrentUser } from "@/hooks/useCurrentUser";

// The query itself, shared with the startup prefetch (src/lib/startup.js).
export const discoverFeedQuery = {
  queryKey: ["discoverFeed"],
  queryFn: async () => {
    const res = await api.functions.invoke("getDiscoverFeed");
    return res.data?.events ?? [];
  },
  staleTime: 60 * 1000,
};

// Upcoming nights for Discover and Activity (get_discover_feed): what's on,
// the nights you hold a ticket for, who's going and the cheapest ticket.
// One cache for both pages.
export function useDiscoverFeed() {
  const { data: me } = useCurrentUser();
  return useQuery({ ...discoverFeedQuery, enabled: !!me });
}
