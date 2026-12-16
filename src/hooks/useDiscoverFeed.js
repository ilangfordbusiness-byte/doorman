import { useQuery } from "@tanstack/react-query";
import { api } from "@/api/data";
import { useCurrentUser } from "@/hooks/useCurrentUser";

// Upcoming nights for Discover and Activity (get_discover_feed): what's on,
// the nights you hold a ticket for, who's going and the cheapest ticket.
// One cache for both pages.
export function useDiscoverFeed() {
  const { data: me } = useCurrentUser();
  return useQuery({
    queryKey: ["discoverFeed"],
    queryFn: async () => {
      const res = await api.functions.invoke("getDiscoverFeed");
      return res.data?.events ?? [];
    },
    enabled: !!me,
    staleTime: 60 * 1000,
  });
}
