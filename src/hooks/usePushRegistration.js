import { useEffect } from "react";
import { useNavigate } from "react-router-dom";
import { api } from "@/api/data";
import { useAuth } from "@/lib/AuthContext";
import { getImpersonation } from "@/lib/impersonation";
import { queryClientInstance } from "@/lib/query-client";
import {
  isNative, pushPermission, requestPushPermission, listenPushToken, requestPushToken,
  getAppVersion, onAppStateChange, onPushTapped, onPushReceived,
} from "@/lib/native";
import { createPushRegistrar } from "@/lib/pushRegistrar";
import { setPushStatus } from "@/lib/pushToken";

// iOS push registration. Runs once a session exists (never on the login
// screen, so the permission prompt has context), asks for permission when
// undecided, then hands the APNs token to register_push_device. It runs again
// each time the app comes to the foreground and sends a token again when the
// server did not save it (src/lib/pushRegistrar.js has the rules). Skipped
// while an admin is impersonating someone — that phone belongs to the admin.
// Taps navigate to the path the sender put in the payload; foreground pushes
// refresh the notification badges. No-op on the web. Mount inside the Router.
export function usePushRegistration() {
  const { isAuthenticated, user } = useAuth();
  const navigate = useNavigate();

  useEffect(() => {
    if (!isNative() || !isAuthenticated || !user?.id) return;
    let appVersion = null;
    const versionReady = getAppVersion().then((v) => { appVersion = v; });
    const registrar = createPushRegistrar({
      checkPermission: pushPermission,
      requestPermission: requestPushPermission,
      listen: listenPushToken,
      requestToken: requestPushToken,
      saveToken: async (token) => {
        await versionReady;
        await api.push.register(token, "ios", appVersion);
      },
      shouldSkip: () => !!getImpersonation(),
      onStatus: (status) => {
        setPushStatus({ ...status, appVersion });
        if (/failed|error|no_token/.test(status.state)) console.warn("push:", status.state, status.detail);
      },
    });
    registrar.start();
    const offState = onAppStateChange((active) => { if (active) registrar.resume(); });
    return () => { offState(); registrar.stop(); };
  }, [isAuthenticated, user?.id]);

  useEffect(() => {
    if (!isNative()) return;
    const offTap = onPushTapped((url) => {
      if (typeof url === "string" && url.startsWith("/") && !url.startsWith("//")) navigate(url);
    });
    const offReceived = onPushReceived(() => {
      queryClientInstance.invalidateQueries({ queryKey: ["notifications"] });
    });
    return () => { offTap(); offReceived(); };
  }, [navigate]);
}
