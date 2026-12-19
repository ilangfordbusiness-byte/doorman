import { Toaster } from "@/components/ui/toaster"
import { Analytics } from '@vercel/analytics/react'
import { QueryClientProvider } from '@tanstack/react-query'
import { queryClientInstance } from '@/lib/query-client'
import { BrowserRouter as Router, Route, Routes, Navigate, useLocation } from 'react-router-dom';
import { lazy, Suspense, useEffect } from 'react';
import { isNative, hideSplash } from '@/lib/native';
import { useDeepLinks } from '@/hooks/useDeepLinks';
import { usePushRegistration } from '@/hooks/usePushRegistration';
import PageNotFound from './lib/PageNotFound';
import { AuthProvider, useAuth } from '@/lib/AuthContext';
import UserNotRegisteredError from '@/components/UserNotRegisteredError';
import UpdateRequiredGate from '@/components/UpdateRequiredGate';
import Layout from './components/Layout';
import ImpersonationBanner from './components/ImpersonationBanner';
import GetAppBanner from './components/GetAppBanner';
import { stashRefFromUrl } from '@/lib/promoterRef';
import { usePasswordRequired } from '@/hooks/usePasswordRequired';
import ChoosePassword from '@/components/ChoosePassword';
import { warmMainPages } from '@/lib/startup';

// Capture a promoter ?ref= before the auth gate decides what to render, so
// attribution survives sign-up flows that never mount EventDetails.
stashRefFromUrl();

const Home = lazy(() => import('./pages/Home'));
const CreateEvent = lazy(() => import('./pages/CreateEvent'));
const EventDetails = lazy(() => import('./pages/EventDetails'));
const GuestlistManagement = lazy(() => import('./pages/GuestlistManagement'));
const DoorList = lazy(() => import('./pages/DoorList'));
const GuestPass = lazy(() => import('./pages/GuestPass'));
const DoormanScanner = lazy(() => import('./pages/DoormanScanner'));
const ResetPassword = lazy(() => import('./pages/ResetPassword'));
const InvitePage = lazy(() => import('./pages/InvitePage'));
const Profile = lazy(() => import('./pages/Profile'));
const PublicBusiness = lazy(() => import('./pages/PublicBusiness'));
const DjProfile = lazy(() => import('./pages/DjProfile'));
const PublicProfile = lazy(() => import('./pages/PublicProfile'));
const HostHub = lazy(() => import('./pages/HostHub'));
const GuestHub = lazy(() => import('./pages/GuestHub'));
const StaffHub = lazy(() => import('./pages/StaffHub'));
const Friends = lazy(() => import('./pages/Friends'));
const EditEvent = lazy(() => import('./pages/EditEvent'));
const TicketCheckout = lazy(() => import('./pages/TicketCheckout'));
const EventAnalytics = lazy(() => import('./pages/EventAnalytics'));
const PromoterPanel = lazy(() => import('./pages/PromoterPanel'));
const PromoterDashboard = lazy(() => import('./pages/PromoterDashboard'));
const BusinessLayout = lazy(() => import('./components/BusinessLayout'));
const BusinessCreateEvent = lazy(() => import('./pages/business/BusinessCreateEvent'));
const BusinessPastEvents = lazy(() => import('./pages/business/BusinessPastEvents'));
const EditBusinessAccount = lazy(() => import('./pages/business/EditBusinessAccount'));
const BusinessInvite = lazy(() => import('./pages/business/BusinessInvite'));
const Admin = lazy(() => import('./pages/Admin'));
// Shown before/without a session (sign-in, legal pages, email links): loaded on
// demand so signed-in visits never download them.
const Login = lazy(() => import('./pages/Login'));
const Privacy = lazy(() => import('./pages/Privacy'));
const Terms = lazy(() => import('./pages/Terms'));
const AuthConfirm = lazy(() => import('./pages/AuthConfirm'));
const Unsubscribe = lazy(() => import('./pages/Unsubscribe'));
const NativeReturn = lazy(() => import('./pages/NativeReturn'));
const DoorLists = lazy(() => import('./pages/DoorLists'));
const DoorListCheckIn = lazy(() => import('./pages/DoorListCheckIn'));
const GuestlistRequest = lazy(() => import('./pages/GuestlistRequest'));
const ShortLink = lazy(() => import('./pages/ShortLink'));
const DoorLinkScanner = lazy(() => import('./pages/DoorLinkScanner'));

const PageLoader = () => (
  <div className="fixed inset-0 flex items-center justify-center bg-background">
    <div className="relative w-16 h-16">
      <div className="absolute inset-0 rounded-full border-4 border-primary/20 border-t-primary animate-spin" />
      <div className="absolute inset-0 flex items-center justify-center">
        <img
          src="/logo-256.png"
          alt="DoorMan"
          className="w-8 h-8 object-contain animate-pulse"
        />
      </div>
    </div>
  </div>
);

const AuthenticatedApp = () => {
  const { isLoadingAuth, isLoadingPublicSettings, authError, isAuthenticated } = useAuth();
  const passwordGate = usePasswordRequired(isAuthenticated);
  // Router location (not window.location) so deep links that navigate a
  // running iOS app to a public page re-render this gate.
  const { pathname } = useLocation();
  // iOS: OAuth callbacks, universal links and doorman:// links. No-op on web.
  useDeepLinks();
  // iOS: register this phone for push once signed in; route notification taps.
  usePushRegistration();
  // iOS: keep the splash up until we know whether there is a session.
  useEffect(() => {
    if (!isLoadingAuth) hideSplash();
  }, [isLoadingAuth]);
  // Once signed in and the first page has had a moment, fetch the code of the
  // other main pages so the first tap on a tab doesn't wait for it.
  useEffect(() => {
    if (!isAuthenticated) return undefined;
    const t = setTimeout(warmMainPages, 2500);
    return () => clearTimeout(t);
  }, [isAuthenticated]);

  // Public pages, reachable with no session (Google's consent screen links here).
  if (pathname === '/privacy') {
    return <Suspense fallback={<PageLoader />}><Privacy /></Suspense>;
  }
  if (pathname === '/terms') {
    return <Suspense fallback={<PageLoader />}><Terms /></Suspense>;
  }
  // Auth email links land here with a token hash; there is no session yet.
  if (pathname === '/auth/confirm' || pathname === '/confirm-email') {
    return <Suspense fallback={<PageLoader />}><AuthConfirm /></Suspense>;
  }
  // The "Unsubscribe" link in every email lands here; the link carries its own token.
  if (pathname === '/unsubscribe') {
    return <Suspense fallback={<PageLoader />}><Unsubscribe /></Suspense>;
  }
  // A door scanner link (/scan#token) opens the scanner for one event with no
  // account. It is the same with or without a session: the link decides.
  // "/scan/…" is a scanner link that was changed on the way: the page says so.
  if (pathname === '/scan' || pathname.startsWith('/scan/')) {
    return <Suspense fallback={<PageLoader />}><DoorLinkScanner /></Suspense>;
  }
  // Stripe redirects the iOS app's browser sheet here; it hands back to the app.
  if (pathname === '/native/return') {
    return <Suspense fallback={<PageLoader />}><NativeReturn /></Suspense>;
  }

  // Short links (/e/<event>, /e/<event>/<promoter>) need no session: the page
  // looks the names up and replaces itself with the long /event/<id> link,
  // which then goes through the normal gate below.
  if (pathname === '/e' || pathname.startsWith('/e/')) {
    return (
      <Suspense fallback={<PageLoader />}>
        <Routes>
          <Route path="/e/:slug" element={<ShortLink />} />
          <Route path="/e/:slug/:name" element={<ShortLink />} />
          <Route path="*" element={<ShortLink />} />
        </Routes>
      </Suspense>
    );
  }

  // Show loading spinner while checking app public settings or auth
  if (isLoadingPublicSettings || isLoadingAuth) {
    return (
      <div className="fixed inset-0 flex items-center justify-center">
        <div className="w-8 h-8 border-4 border-slate-200 border-t-slate-800 rounded-full animate-spin"></div>
      </div>
    );
  }

  // Handle authentication errors
  if (authError) {
    if (authError.type === 'user_not_registered') {
      return <UserNotRegisteredError />;
    } else if (authError.type === 'auth_required') {
      // Logged-out visitors can PREVIEW a shared event, business page or
      // profile and sign up only when they try to join. Only the bare
      // event/invite/business/profile/guestlist-link pages open this way; every deeper or
      // unrelated route still shows the sign-in screen.
      if (/^\/(event|invite|b|u|g)\/[^/]+$/.test(pathname)) {
        return (
          <Suspense fallback={<PageLoader />}>
            <Routes>
              <Route path="/event/:id" element={<EventDetails />} />
              <Route path="/invite/:code" element={<InvitePage />} />
              <Route path="/b/:id" element={<PublicBusiness />} />
              <Route path="/u/:id" element={<PublicProfile />} />
              <Route path="/g/:token" element={<GuestlistRequest />} />
            </Routes>
          </Suspense>
        );
      }
      return <Suspense fallback={<PageLoader />}><Login /></Suspense>;
    }
  }

  // The email was confirmed away from where the sign-up started, so the
  // account has no password yet: ask for one before anything else. The reset
  // page sets a password too, so it stays reachable.
  if (passwordGate.required && pathname !== '/reset-password') {
    return <ChoosePassword reason="signed-in" onDone={passwordGate.done} />;
  }

  // Render the main app
  return (
    <Suspense fallback={<PageLoader />}>
    <ImpersonationBanner />
    <Routes>
      <Route element={<Layout />}>
        <Route path="/" element={<Home />} />
        <Route path="/create-event" element={<CreateEvent />} />
        <Route path="/event/:id" element={<EventDetails />} />
        <Route path="/event/:id/guestlist" element={<GuestlistManagement />} />
        <Route path="/event/:id/door" element={<DoorList />} />
        <Route path="/event/:id/edit" element={<EditEvent />} />
        <Route path="/event/:id/checkout" element={<TicketCheckout />} />
        <Route path="/event/:id/analytics" element={<EventAnalytics />} />
        <Route path="/event/:id/promoters" element={<PromoterPanel />} />
        <Route path="/promoter/:code" element={<PromoterDashboard />} />
        <Route path="/host" element={<HostHub />} />
        <Route path="/guest" element={<GuestHub />} />
        <Route path="/staff" element={<StaffHub />} />
        <Route path="/friends" element={<Friends />} />
        <Route path="/invite/:code" element={<InvitePage />} />
        <Route path="/profile" element={<Profile />} />
        <Route path="/b/:id" element={<PublicBusiness />} />
        <Route path="/dj/:id" element={<DjProfile />} />
        <Route path="/u/:id" element={<PublicProfile />} />
        <Route path="/business/:id/invite" element={<BusinessInvite />} />
        <Route path="/admin" element={<Admin />} />
        <Route path="/door-lists" element={<DoorLists />} />
        <Route path="/door-lists/:id" element={<DoorListCheckIn />} />
        <Route path="*" element={<PageNotFound />} />
      </Route>
      <Route path="/pass/:id" element={<GuestPass />} />
      <Route path="/g/:token" element={<GuestlistRequest />} />
      <Route path="/scanner" element={<DoormanScanner />} />
      <Route path="/reset-password" element={<ResetPassword />} />
      <Route path="/business/:id/edit" element={<EditBusinessAccount />} />
      <Route element={<BusinessLayout />}>
        <Route path="/business/create-event" element={<BusinessCreateEvent />} />
        <Route path="/business/past-events" element={<BusinessPastEvents />} />
      </Route>
      <Route path="/business" element={<Navigate to="/business/create-event" replace />} />
    </Routes>
    </Suspense>
  );
};


function App() {

  return (
    <AuthProvider>
      <QueryClientProvider client={queryClientInstance}>
        <Router>
          {/* Mobile website on iOS only; renders nothing everywhere else. */}
          <GetAppBanner />
          <AuthenticatedApp />
        </Router>
        <Toaster />
        <UpdateRequiredGate />
        {/* Vercel analytics only exists for the web deployment. */}
        {!isNative() && <Analytics />}
      </QueryClientProvider>
    </AuthProvider>
  )
}

export default App