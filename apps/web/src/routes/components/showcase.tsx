// The components pages' helper. An Example is one state of a component in a
// frame with a width switch (Phone 375px, Tablet 768px, Laptop 1280px, Full). A
// frame wider than the space scrolls sideways inside itself, never the page.
// Nothing is remembered: every example starts at Full.

import { type ReactNode, useId, useState } from "react";
import {
  ToggleGroup,
  ToggleGroupItem,
} from "../../ui/supabase/src/components/shadcn/ui/toggle-group.tsx";

const WIDTHS = [
  { key: "phone", label: "Phone", px: 375 },
  { key: "tablet", label: "Tablet", px: 768 },
  { key: "laptop", label: "Laptop", px: 1280 },
  { key: "full", label: "Full", px: null },
] as const;

type WidthKey = (typeof WIDTHS)[number]["key"];

export function Example({
  title,
  note,
  children,
}: {
  title: string;
  note?: string;
  children: ReactNode;
}) {
  const [width, setWidth] = useState<WidthKey>("full");
  const px = WIDTHS.find((w) => w.key === width)?.px ?? null;
  const titleId = useId();
  return (
    <section aria-labelledby={titleId} className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-2">
        <div className="min-w-0">
          <h3 id={titleId} className="text-sm font-medium text-foreground">
            {title}
          </h3>
          {note && <p className="text-xs text-foreground-lighter">{note}</p>}
        </div>
        <ToggleGroup
          type="single"
          variant="segmented"
          tone="outline"
          size="sm"
          allowDeselect={false}
          value={width}
          onValueChange={(v: string) => v && setWidth(v as WidthKey)}
          aria-label={`Width for ${title}`}
        >
          {WIDTHS.map((w) => (
            <ToggleGroupItem
              key={w.key}
              value={w.key}
              title={w.px ? `${w.px}px` : "The full width of this page"}
              className="px-2.5"
            >
              {w.label}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </div>
      <div className="max-w-full overflow-x-auto rounded-lg border bg-background">
        {/* The frame is the screen: 16px gutters, like a page on a phone. A container, so examples lay out by the frame's width, not the window's. */}
        <div className="@container p-4" style={px ? { width: px } : undefined}>
          {children}
        </div>
      </div>
    </section>
  );
}
