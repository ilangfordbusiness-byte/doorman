import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/api/data";
import { useCurrentUser } from "@/hooks/useCurrentUser";
import { Plus, ArrowLeft, Mic2, Users, QrCode, Share2, ScanLine, ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import EventCard from "../components/EventCard";
import LoadingSpinner from "../components/LoadingSpinner";

export default function HostHub() {
  const { data: me } = useCurrentUser();
  const { data: events = [], isLoading: loading } = useQuery({
    queryKey: ["hostEvents"],
    queryFn: async () => {
      const evs = await api.entities.Event.filter({ host_email: me.email }, "-date");
      return evs.filter((e) => !e.business_id);
    },
    enabled: !!me,
    staleTime: 60 * 1000,
  });

  return (
    <div className="max-w-lg mx-auto px-4 pt-4 pb-8 lg:max-w-[1180px] lg:px-10 lg:pt-8 lg:pb-16">
      <div className="flex items-center gap-3 mb-6 lg:mb-8">
        <Link to="/" className="lg:hidden">
          <Button variant="ghost" size="icon" className="rounded-full">
            <ArrowLeft className="w-5 h-5" />
          </Button>
        </Link>
        <div className="flex-1">
          <h1 className="font-heading font-bold text-xl lg:text-[44px] lg:tracking-[-0.03em] lg:leading-none">My Events</h1>
          <p className="text-xs text-muted-foreground lg:text-[15px] lg:mt-3">Events you're hosting</p>
        </div>
        <Link to="/create-event">
          <Button size="sm" className="rounded-full gap-1.5 bg-primary hover:bg-primary/90 lg:h-11 lg:px-5 lg:text-sm">
            <Plus className="w-4 h-4" /> New
          </Button>
        </Link>
      </div>

      <Link to="/staff" className="flex items-center gap-3 bg-card rounded-2xl border border-border p-3.5 mb-4 lg:mb-8 lg:max-w-md lg:hover:border-cyan-400/40 active:scale-[0.98] transition">
        <div className="w-10 h-10 rounded-xl bg-cyan-500/10 flex items-center justify-center border border-white/5">
          <ScanLine className="w-5 h-5 text-cyan-400" />
        </div>
        <div className="flex-1">
          <p className="font-heading font-semibold text-sm">Doorman Scanner</p>
          <p className="text-xs text-muted-foreground">Scan QR codes & check guests in</p>
        </div>
        <ChevronRight className="w-4 h-4 text-muted-foreground" />
      </Link>

      {loading ? (
        <LoadingSpinner />
      ) : events.length === 0 ? (
        <div className="flex flex-col items-center pt-4 pb-8 text-center lg:max-w-2xl lg:mx-auto">
          <div className="w-16 h-16 rounded-2xl bg-primary/10 flex items-center justify-center mb-4">
            <Mic2 className="w-8 h-8 text-primary" />
          </div>
          <h3 className="font-heading font-semibold text-foreground">No events yet</h3>
          <p className="text-sm text-muted-foreground mt-1 mb-6">Create your first event and start inviting</p>
          <Link to="/create-event" className="w-full lg:max-w-sm">
            <Button className="w-full h-12 rounded-xl bg-primary font-semibold">+ Create Event</Button>
          </Link>
          {/* How it works */}
          <div className="w-full mt-8 text-left space-y-3 lg:space-y-0 lg:grid lg:grid-cols-2 lg:gap-3">
            <p className="text-xs text-muted-foreground uppercase tracking-widest font-semibold lg:col-span-2 lg:mb-1">How it works</p>
            {[
              { icon: <Mic2 className="w-4 h-4 text-violet-400" />, title: "Create an event", desc: "Set the date, venue, dress code and capacity" },
              { icon: <Share2 className="w-4 h-4 text-amber-400" />, title: "Share the invite link", desc: "Send a unique link to your guests" },
              { icon: <Users className="w-4 h-4 text-emerald-400" />, title: "Manage the guestlist", desc: "Approve, deny or waitlist requests" },
              { icon: <QrCode className="w-4 h-4 text-sky-400" />, title: "Check in at the door", desc: "Guests show their QR pass to get in" },
            ].map((step, i) => (
              <div key={i} className="flex items-start gap-3 bg-secondary/40 rounded-xl p-4 border border-border/50">
                <div className="w-8 h-8 rounded-lg bg-secondary flex items-center justify-center flex-shrink-0 mt-0.5">{step.icon}</div>
                <div>
                  <p className="text-sm font-semibold text-foreground">{step.title}</p>
                  <p className="text-xs text-muted-foreground mt-0.5">{step.desc}</p>
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : (
        <div className="space-y-3 lg:space-y-0 lg:grid lg:grid-cols-2 xl:grid-cols-3 lg:gap-6">
          {events.map((event) => <EventCard key={event.id} event={event} />)}
        </div>
      )}
    </div>
  );
}