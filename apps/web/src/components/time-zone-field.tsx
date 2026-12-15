// The time-zone picker of the new-project form and the project settings: a
// searchable list of every zone the browser knows, under the names the API
// saves (lib/time-zones.ts), each with its offset now.

import { Check, ChevronDown } from "lucide-react";
import { type ReactNode, useId, useMemo, useState } from "react";
import { canonicalTimeZone, readableZone, timeZones } from "../lib/time-zones.ts";
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
} from "../ui/supabase/src/components/shadcn/ui/command.tsx";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "../ui/supabase/src/components/shadcn/ui/popover.tsx";
import { selectTriggerVariants } from "../ui/supabase/src/components/shadcn/ui/select-trigger.tsx";
import { cn } from "../ui/supabase/src/lib/utils/cn.ts";

export function TimeZoneField({
  value,
  onChange,
  disabled,
  label = "Time zone",
  help = "Days and charts in this project follow this time zone.",
  hideLabel = false,
}: {
  value: string;
  onChange: (zone: string) => void;
  disabled: boolean;
  label?: string;
  help?: ReactNode;
  /** The label is shown by the caller (a settings row). */
  hideLabel?: boolean;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const zones = useMemo(() => timeZones(), []);
  const shown = canonicalTimeZone(value) ?? value;
  const current = zones.find((z) => z.zone === shown);
  return (
    <div className="flex flex-col gap-2 text-sm">
      <span id={`${id}-label`} className={hideLabel ? "sr-only" : "text-foreground"}>
        {label}
      </span>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild disabled={disabled}>
          <button
            type="button"
            role="combobox"
            aria-expanded={open}
            aria-labelledby={`${id}-label`}
            aria-describedby={help ? `${id}-help` : undefined}
            className={cn(selectTriggerVariants({ size: "small" }), "text-base md:text-sm")}
          >
            <span className="min-w-0 flex-1 truncate text-left text-foreground">
              {readableZone(shown)}
            </span>
            {current?.offset && (
              <span className="tabular shrink-0 text-foreground-lighter">{current.offset}</span>
            )}
            <ChevronDown size={16} strokeWidth={1.5} className="shrink-0 text-foreground-lighter" />
          </button>
        </PopoverTrigger>
        <PopoverContent align="start" sameWidthAsTrigger className="p-0">
          <Command>
            <CommandInput placeholder="Search time zones" className="text-base md:text-sm" />
            <CommandList className="max-h-72">
              <CommandEmpty>No time zone found</CommandEmpty>
              {zones.map((z) => (
                <CommandItem
                  key={z.zone}
                  value={z.zone}
                  keywords={[readableZone(z.zone), z.offset]}
                  onSelect={() => {
                    onChange(z.zone);
                    setOpen(false);
                  }}
                  className="gap-2 py-2 text-sm"
                >
                  <Check
                    size={14}
                    className={cn("shrink-0", z.zone === shown ? "text-brand-600" : "invisible")}
                  />
                  <span className="min-w-0 flex-1 truncate">{readableZone(z.zone)}</span>
                  <span className="tabular shrink-0 text-xs text-foreground-lighter">
                    {z.offset}
                  </span>
                </CommandItem>
              ))}
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
      {help && (
        <p id={`${id}-help`} className="text-foreground-lighter leading-normal">
          {help}
        </p>
      )}
    </div>
  );
}
