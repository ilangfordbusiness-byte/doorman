import { useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "@/api/data";
import { useToast } from "@/components/ui/use-toast";
import { useCurrentUser } from "@/hooks/useCurrentUser";

// Friend requests from Discover and Activity: send, answer, cancel.
// An in-flight lock stops a double tap from sending a second insert or answer
// (the database's unique(sender_id, receiver_id) would reject it, but as a
// stray error toast). Keyed by email for sends, by request id otherwise.
export function useFriendActions() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const { data: me } = useCurrentUser();
  const busyRef = useRef(new Set());
  const [busy, setBusy] = useState(() => new Set());
  const mark = (key, on) => {
    if (on) busyRef.current.add(key); else busyRef.current.delete(key);
    setBusy(new Set(busyRef.current));
  };

  // Who's going and the suggestions both change when a friendship does.
  function refreshSocial() {
    queryClient.invalidateQueries({ queryKey: ["friendsData"] });
    queryClient.invalidateQueries({ queryKey: ["notifications"] });
    queryClient.invalidateQueries({ queryKey: ["discoverFeed"] });
    queryClient.invalidateQueries({ queryKey: ["friendSuggestions"] });
    queryClient.invalidateQueries({ queryKey: ["activityFeed"] });
  }

  async function sendRequest(target) {
    const user = /** @type {any} */ (me);
    if (!user || !target?.email || busyRef.current.has(target.email)) return false;
    mark(target.email, true);
    try {
      await api.entities.FriendRequest.create({
        sender_email: user.email,
        sender_name: user.full_name,
        sender_picture: user.profile_picture || "",
        receiver_email: target.email,
        receiver_name: target.full_name,
        receiver_picture: target.profile_picture || "",
        status: "pending",
      });
      // Not the suggestions: the person stays on the list as "Requested".
      queryClient.invalidateQueries({ queryKey: ["friendsData"] });
      toast({ title: `Request sent to ${String(target.full_name || "them").split(" ")[0]}` });
      return true;
    } catch (e) {
      toast({ title: e?.message || "Couldn't send request", variant: "destructive" });
      return false;
    } finally {
      mark(target.email, false);
    }
  }

  async function respond(req, status) {
    if (busyRef.current.has(req.id)) return;
    mark(req.id, true);
    try {
      await api.entities.FriendRequest.update(req.id, { status });
      refreshSocial();
      if (status === "accepted") {
        toast({ title: `You and ${String(req.sender_name || "they").split(" ")[0]} are now friends` });
      }
    } catch (e) {
      toast({ title: e?.message || "Couldn't update request", variant: "destructive" });
    } finally {
      mark(req.id, false);
    }
  }

  async function cancelRequest(req) {
    if (busyRef.current.has(req.id)) return;
    mark(req.id, true);
    try {
      await api.entities.FriendRequest.delete(req.id);
      queryClient.invalidateQueries({ queryKey: ["friendsData"] });
      toast({ title: "Request cancelled" });
    } catch (e) {
      toast({ title: e?.message || "Couldn't cancel request", variant: "destructive" });
    } finally {
      mark(req.id, false);
    }
  }

  return { sendRequest, respond, cancelRequest, busy };
}
