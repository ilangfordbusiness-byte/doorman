import { Outlet, Navigate, useLocation } from "react-router-dom";
import PhoneSetupGate from "./PhoneSetupGate";
import BottomNav from "./BottomNav";
import DesktopNav from "./DesktopNav";
import { useCurrentUser } from "@/hooks/useCurrentUser";

const PERSONAL_ONLY = ["/", "/host", "/guest", "/friends", "/staff", "/profile", "/create-event"];

export default function Layout() {
  const { data: me } = useCurrentUser();
  const location = useLocation();

  // In business mode, block personal-only pages and send the user to the business hub.
  if (me?.active_business_id && PERSONAL_ONLY.includes(location.pathname)) {
    return <Navigate to="/business/create-event" replace />;
  }

  // On a computer the bottom tab bar becomes a side menu (DesktopNav): the
  // page is padded by its width instead of the bar's height.
  const sideNav = !me?.active_business_id;
  return (
    <PhoneSetupGate>
      <div className={`min-h-screen bg-background pb-[calc(52px+env(safe-area-inset-bottom))] ${sideNav ? "side-nav-shell lg:pb-0 lg:pl-[var(--side-nav)]" : ""}`}>
        <Outlet />
        {sideNav && <DesktopNav />}
      </div>
      {sideNav && <BottomNav />}
    </PhoneSetupGate>
  );
}