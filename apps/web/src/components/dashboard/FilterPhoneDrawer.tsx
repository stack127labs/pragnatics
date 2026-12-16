// Lazily loaded phone bottom sheet (vaul) for FilterChips so desktop users
// never download the drawer library.

import type { ReactNode, RefObject } from "react";
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerTitle,
} from "../../ui/supabase/src/components/shadcn/ui/drawer.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";

export function FilterPhoneDrawer({
  open,
  hasField,
  title,
  contentRef,
  onOpenChange,
  onOpenAutoFocus,
  onEscapeKeyDown,
  onCloseAutoFocus,
  children,
}: {
  open: boolean;
  hasField: boolean;
  title: string;
  contentRef: RefObject<HTMLDivElement | null>;
  onOpenChange: (open: boolean) => void;
  onOpenAutoFocus: (e: Event) => void;
  onEscapeKeyDown: (e: KeyboardEvent) => void;
  onCloseAutoFocus: (e: Event) => void;
  children: ReactNode;
}) {
  return (
    <Drawer open={open} onOpenChange={onOpenChange} autoFocus>
      <DrawerContent
        ref={contentRef}
        onOpenAutoFocus={onOpenAutoFocus}
        onEscapeKeyDown={onEscapeKeyDown}
        onCloseAutoFocus={onCloseAutoFocus}
        className={cn("flex flex-col outline-none", hasField ? "h-[85vh]" : "max-h-[85vh]")}
      >
        <DrawerTitle className={hasField ? "sr-only" : "px-4 pb-2 pt-3.5 text-base font-medium"}>
          {title}
        </DrawerTitle>
        <DrawerDescription className="sr-only">
          {hasField ? "Tick values, pick is or is not, then Apply." : "Pick what to filter by."}
        </DrawerDescription>
        {children}
      </DrawerContent>
    </Drawer>
  );
}

export default FilterPhoneDrawer;
