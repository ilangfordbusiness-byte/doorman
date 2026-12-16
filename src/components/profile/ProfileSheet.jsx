import { Drawer, DrawerContent, DrawerTitle, DrawerDescription } from "@/components/ui/drawer";

// The bottom sheet every part of the profile page opens (edit profile, DJ
// profile, promoter, business accounts, blocked users, all nights). A vaul
// drawer: swipe down or tap outside to close, scrolls inside when tall.
// `dismissible={false}` while a save is running keeps it open.
export default function ProfileSheet({ open, onOpenChange, title, description = "", dismissible = true, children }) {
  return (
    <Drawer open={open} onOpenChange={(o) => { if (dismissible || o) onOpenChange(o); }}>
      <DrawerContent
        className="bg-card border-border max-h-[92dvh]"
        {...(description ? {} : { "aria-describedby": undefined })}
      >
        <div className="overflow-y-auto overscroll-contain px-[18px] pt-3 pb-[calc(env(safe-area-inset-bottom)+22px)] max-w-[430px] w-full mx-auto">
          <DrawerTitle className="font-heading font-bold text-xl tracking-tight">{title}</DrawerTitle>
          {description
            ? <DrawerDescription className="text-[13px] text-muted-foreground mt-1.5 leading-relaxed">{description}</DrawerDescription>
            : null}
          <div className="mt-4">{children}</div>
        </div>
      </DrawerContent>
    </Drawer>
  );
}
