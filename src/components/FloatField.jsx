// A text field whose label sits inside it and moves up when the field has
// focus or a value. Used by sign-up (Login) and the profile's edit sheet.
// `children` is drawn over the field (a Show button, a fixed "@").
export default function FloatField({ id, label, className = "", inputClassName = "", children = null, ...input }) {
  return (
    <div className={`relative ${className}`}>
      <input
        id={id}
        placeholder=" "
        className={`peer w-full h-14 rounded-2xl bg-secondary border border-[hsl(240_10%_16%)] px-[14px] pt-[22px] pb-[6px] text-[16px] text-foreground outline-none transition-[border-color,box-shadow] focus:border-primary focus:shadow-[0_0_0_4px_hsl(270_90%_65%/0.18)] disabled:text-muted-foreground ${inputClassName}`}
        {...input}
      />
      <label
        htmlFor={id}
        className="absolute left-[15px] top-[18px] text-[16px] text-[hsl(240_8%_55%)] pointer-events-none transition-all peer-focus:top-2 peer-focus:text-[11.5px] peer-focus:font-medium peer-[:not(:placeholder-shown)]:top-2 peer-[:not(:placeholder-shown)]:text-[11.5px] peer-[:not(:placeholder-shown)]:font-medium"
      >
        {label}
      </label>
      {children}
    </div>
  );
}
