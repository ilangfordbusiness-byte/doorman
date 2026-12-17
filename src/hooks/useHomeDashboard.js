import { useQuery } from "@tanstack/react-query";
import { api } from "@/api/data";
import { useCurrentUser } from "@/hooks/useCurrentUser";

// The query itself, shared with the startup prefetch (src/lib/startup.js).
export const homeDashboardQuery = {
  queryKey: ["home"],
  queryFn: async () => (await api.functions.invoke("getHomeDashboard")).data,
  staleTime: 60 * 1000,
};

// The home dashboard payload (getHomeDashboard): the user's next event, the
// friends going to it, and the suggested event. One cache ("home") for the
// home page and the profile page's "friends going" line.
export function useHomeDashboard() {
  const { data: me } = useCurrentUser();
  return useQuery({ ...homeDashboardQuery, enabled: !!me });
}
