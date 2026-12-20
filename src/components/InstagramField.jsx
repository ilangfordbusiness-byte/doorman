import FloatField from "@/components/FloatField";

// The Instagram handle at sign-up (Login and the guestlist link), without its @.
export default function InstagramField({ id, value, onChange, inputClassName = "", ...rest }) {
  return (
    <FloatField id={id} label="Instagram handle" inputClassName={`pl-[30px] ${inputClassName}`}
      autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false}
      value={value} onChange={(e) => onChange(e.target.value.replace(/^@/, ""))} required {...rest}>
      {/* The @ shows with the text, once the label has moved up. */}
      <span aria-hidden="true" className="absolute left-[15px] top-[23px] text-[16px] leading-[26px] text-[hsl(240_8%_55%)] pointer-events-none opacity-0 transition-opacity peer-focus:opacity-100 peer-[:not(:placeholder-shown)]:opacity-100">@</span>
    </FloatField>
  );
}
