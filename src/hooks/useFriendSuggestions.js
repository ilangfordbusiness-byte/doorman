import { useInfiniteQuery } from "@tanstack/react-query";
import { api } from "@/api/data";

// People you may know (get_friend_suggestions), ten at a time. Every list
// (the long one on Activity, the short ones on Discover) reads these same
// pages and shows as many rows as it wants, so one fetch serves them all.
export const SUGGESTIONS_PAGE = 10;

export function friendSuggestionsQuery(reason = null) {
  return {
    queryKey: ["friendSuggestions", reason],
    queryFn: async ({ pageParam = 0 }) => {
      const res = await api.functions.invoke("getFriendSuggestions", { offset: pageParam, limit: SUGGESTIONS_PAGE, reason });
      return res.data;
    },
    initialPageParam: 0,
    // The next page starts after the people still loaded, so hiding someone
    // (who then drops out on the server too) never skips the next person.
    getNextPageParam: (last, all) => (last?.hasMore ? all.reduce((n, p) => n + (p?.items?.length ?? 0), 0) : undefined),
    staleTime: 5 * 60 * 1000,
  };
}

export function useFriendSuggestions(reason = null) {
  return useInfiniteQuery(friendSuggestionsQuery(reason));
}
