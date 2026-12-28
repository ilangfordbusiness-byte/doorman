import { Link } from "react-router-dom";
import moment from "moment";
import { coverStyleFor } from "@/lib/eventCover";

// One night on the profile: the event poster (an uploaded image or a preset
// gradient cover), a tag for upcoming or hosted nights, the title and the date.
// `wide` fills a grid cell (the "See all" sheet) instead of the fixed strip width.
// On a computer (lg) the strip is a grid, so the strip card fills its cell too.
export default function NightCard({ night, wide = false, onNavigate = undefined }) {
  const { event, upcoming, hosted } = night;
  const preset = coverStyleFor(event.cover_image);
  const image = !preset && event.cover_image ? event.cover_image : null;
  const date = moment(event.date);
  const when = upcoming
    ? date.format("ddd D MMM")
    : date.year() === moment().year() ? date.format("D MMM") : date.format("MMM YYYY");
  const tag = upcoming ? "Upcoming" : hosted ? "Hosted" : null;

  return (
    <Link
      to={`/event/${event.id}`}
      onClick={onNavigate}
      className={`${wide ? "min-w-0" : "w-[118px] shrink-0 snap-start lg:w-auto lg:min-w-0"} group block active:scale-[0.98] transition-transform`}
    >
      <div
        className="relative aspect-[118/150] rounded-2xl overflow-hidden border border-white/[0.08] bg-[linear-gradient(140deg,hsl(270_50%_22%),hsl(320_50%_18%))] transition-[transform,border-color] duration-300 lg:group-hover:-translate-y-1 lg:group-hover:border-[hsl(270_90%_65%/0.45)]"
        style={preset || undefined}
      >
        {image && <img src={image} alt="" loading="lazy" decoding="async" className="absolute inset-0 w-full h-full object-cover" />}
        {tag && (
          <span className={`absolute top-2 left-2 text-[10px] font-bold px-[7px] py-[3px] rounded-full text-white ${upcoming ? "bg-[hsl(270_90%_60%)]" : "bg-black/60 backdrop-blur-md"}`}>
            {tag}
          </span>
        )}
      </div>
      <p className="mt-[7px] text-[13px] font-semibold truncate">{event.title}</p>
      <p className="text-[11px] text-muted-foreground mt-0.5">{when}</p>
    </Link>
  );
}
