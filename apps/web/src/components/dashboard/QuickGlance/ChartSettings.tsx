// The chart's settings menu: line or bar.

import { Settings } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "../../../ui/supabase/src/components/shadcn/ui/dropdown-menu.tsx";
import type { QuickGlanceChartType } from "./props.ts";

/** The chart's settings: line or bar. */
export function ChartSettings({
  chartType,
  onChartType,
}: {
  chartType: QuickGlanceChartType;
  onChartType: (type: QuickGlanceChartType) => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label="Chart settings"
          title="Chart settings"
          className="-my-1 flex size-7 shrink-0 items-center justify-center rounded-md text-foreground-lighter transition-colors hover:bg-surface-200 hover:text-foreground focus-visible:outline-2 focus-visible:outline-brand data-[state=open]:bg-surface-200 data-[state=open]:text-foreground"
        >
          <Settings aria-hidden className="size-4" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-40">
        <DropdownMenuLabel>Chart</DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={chartType}
          onValueChange={(v) => onChartType(v === "bar" ? "bar" : "line")}
        >
          <DropdownMenuRadioItem value="line">Line</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="bar">Bar</DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
