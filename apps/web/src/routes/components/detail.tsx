// /components/SLUG: one component's page, every state in sample data. The
// route (router.tsx) shows Not found for a slug not in registry.ts.

import { Link, useParams } from "@tanstack/react-router";
import { ChevronLeft } from "lucide-react";
import type { ComponentType } from "react";
import { DatePickerExamples } from "./date-picker.tsx";
import { DropdownExamples } from "./dropdown.tsx";
import { FilterChipsExamples } from "./filter-chips.tsx";
import { FiltersExamples } from "./filters.tsx";
import { FullListExamples } from "./full-list.tsx";
import { NoteExamples } from "./note.tsx";
import { OptionSelectorExamples } from "./option-selector.tsx";
import { ComponentsFrame } from "./page.tsx";
import { QuickGlanceExamples } from "./quick-glance.tsx";
import { findComponent } from "./registry.ts";
import { StackedBarExamples } from "./stacked-bar.tsx";
import { TableCardExamples } from "./table-card.tsx";
import { TopListExamples } from "./top-list.tsx";

const EXAMPLES: Record<string, ComponentType> = {
  "quick-glance": QuickGlanceExamples,
  "top-list": TopListExamples,
  "full-list": FullListExamples,
  "date-picker": DatePickerExamples,
  dropdown: DropdownExamples,
  "option-selector": OptionSelectorExamples,
  note: NoteExamples,
  filters: FiltersExamples,
  "filter-chips": FilterChipsExamples,
  "stacked-bar": StackedBarExamples,
  "table-card": TableCardExamples,
};

export function ComponentRoute() {
  const { component: slug } = useParams({ from: "/components/$component" });
  const entry = findComponent(slug);
  const Examples = EXAMPLES[slug];
  if (!entry || !Examples) return null;
  return (
    <ComponentsFrame title={`${entry.name} · Components`}>
      <Link
        to="/components"
        className="mb-4 inline-flex items-center gap-1 text-sm text-foreground-light hover:text-foreground"
      >
        <ChevronLeft aria-hidden className="size-4" />
        Components
      </Link>
      <header className="mb-8 border-b pb-3 md:mb-10">
        <h1 className="text-2xl tracking-tight text-foreground">{entry.name}</h1>
        <p className="mt-1 text-sm text-foreground-light">{entry.description}</p>
      </header>
      <div className="flex flex-col gap-10">
        <Examples />
      </div>
    </ComponentsFrame>
  );
}
