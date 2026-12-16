import { useQuery } from "@tanstack/react-query";
import { api } from "@/api/data";
import { useCurrentUser } from "@/hooks/useCurrentUser";

// The home dashboard payload (getHomeDashboard): the user's next event, the
// friends going to it, and the suggested event. One cache ("home") for the
// home page and the profile page's "friends going" line.
export function useHomeDashboard() {
  const { data: me } = useCurrentUser();
  return useQuery({
    queryKey: ["home"],
    queryFn: async () => (await api.functions.invoke("getHomeDashboard")).data,
    enabled: !!me,
    staleTime: 60 * 1000,
  });
}
