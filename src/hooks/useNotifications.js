import { useQuery } from "@tanstack/react-query";
import { api } from "@/api/data";
import { useCurrentUser } from "./useCurrentUser";

// The query itself, shared with the startup prefetch (src/lib/startup.js) so
// both fill the same cache entry.
export const notificationsQuery = {
  queryKey: ["notifications"],
  queryFn: async () => {
    const res = await api.functions.invoke("getNotifications");
    return res.data;
  },
  staleTime: 60 * 1000,
};

// Shared notification counts (co-host invites, friend requests, event invites)
// so badges across Home, BottomNav and Profile reuse one cached fetch.
export function useNotifications() {
  const { data: me } = useCurrentUser();
  return useQuery({ ...notificationsQuery, enabled: !!me });
}
