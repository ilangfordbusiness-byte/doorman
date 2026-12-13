// An event's cover photo filling a 4:5 portrait card (the Instagram poster
// shape). A 4:5 poster fills the frame exactly; any other shape (square,
// landscape) is shown whole over a blurred copy of itself, so no text on the
// poster is cut off. The parent must be `relative` with a fixed aspect ratio.
export default function PosterFill({ src, alt, className = "" }) {
  return (
    <>
      <img src={src} alt="" aria-hidden="true" loading="lazy" decoding="async"
        className="absolute inset-0 w-full h-full object-cover scale-110 blur-2xl opacity-60" />
      <img src={src} alt={alt} loading="lazy" decoding="async"
        className={`relative w-full h-full object-contain ${className}`} />
    </>
  );
}
