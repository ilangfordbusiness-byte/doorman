import { useToast } from "@/components/ui/use-toast";
import { useCurrentUser } from "@/hooks/useCurrentUser";
import { shareUrl } from "@/lib/native";
import { appBaseUrl, withPreviewVersion } from "@/lib/appUrl";

// Share (or copy) the signed-in user's profile link, /u/<id>: the same link as
// the share button on the Profile page.
export function useShareProfile() {
  const { toast } = useToast();
  const { data: me } = useCurrentUser();
  return async function share() {
    const user = /** @type {any} */ (me);
    if (!user?.id) return;
    const url = withPreviewVersion(`${appBaseUrl()}/u/${user.id}`, user.full_name, user.profile_picture, user.location);
    const result = await shareUrl({ title: `${user.full_name} on DoorMan`, url });
    if (result === "copied") toast({ title: "Profile link copied" });
  };
}
