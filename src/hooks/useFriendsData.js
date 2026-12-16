import { useQuery } from "@tanstack/react-query";
import { api } from "@/api/data";
import { useCurrentUser } from "@/hooks/useCurrentUser";

// The signed-in user's friends, pending requests and sent requests, from their
// friend_requests rows. One cache ("friendsData") for the Friends page and the
// profile page, so both always show the same friends.
export async function loadFriendsData(me) {
  const [sent, received] = await Promise.all([
    api.entities.FriendRequest.filter({ sender_email: me.email }),
    api.entities.FriendRequest.filter({ receiver_email: me.email }),
  ]);
  const acceptedSent = sent.filter((r) => r.status === "accepted").map((r) => ({ email: r.receiver_email, name: r.receiver_name, picture: r.receiver_picture }));
  const acceptedReceived = received.filter((r) => r.status === "accepted").map((r) => ({ email: r.sender_email, name: r.sender_name, picture: r.sender_picture }));
  return {
    me,
    friends: [...acceptedSent, ...acceptedReceived],
    requests: received.filter((r) => r.status === "pending"),
    // Requests I sent that are still waiting (the Requests tab can cancel them).
    sent: sent.filter((r) => r.status === "pending"),
    sentSet: new Set(sent.map((r) => r.receiver_email)),
  };
}

export function useFriendsData() {
  const { data: me } = useCurrentUser();
  return useQuery({
    queryKey: ["friendsData"],
    queryFn: () => loadFriendsData(me),
    enabled: !!me,
    staleTime: 60 * 1000,
  });
}
