// The components on /components, in the order they are listed. Each one has
// its own page at /components/SLUG (detail.tsx maps the slug to its examples).
// Only names here, so the list page loads none of the components' code.

export type ComponentEntry = {
  slug: string;
  name: string;
  description: string;
  /** How many examples its page shows. Update it with the page. */
  examples: number;
};

export const COMPONENTS: ComponentEntry[] = [
  {
    slug: "quick-glance",
    name: "Quick glance",
    description:
      "The main numbers for a period at a glance; each one is a tab that shows it over time, against the period before.",
    examples: 14,
  },
  {
    slug: "top-list",
    name: "Top list",
    description:
      "The biggest names of one breakdown (pages, sources, countries…) with a bar behind each row, tabs, View all, and several number columns when needed.",
    examples: 12,
  },
  {
    slug: "full-list",
    name: "Full list",
    description:
      "The pop-up behind View all: every row with search, sortable columns, a Columns menu and more rows as you scroll; full screen on phones.",
    examples: 7,
  },
  {
    slug: "date-picker",
    name: "Date range picker",
    description:
      "One button that opens presets, two months and typed days; a bottom sheet on phones. Changes only on Apply.",
    examples: 9,
  },
  {
    slug: "dropdown",
    name: "Dropdown button",
    description:
      "Picks one value from a menu with a tick on the current one: a bordered field for toolbars, a quiet text button inside cards.",
    examples: 5,
  },
  {
    slug: "option-selector",
    name: "Option selector",
    description:
      "A few choices all visible, the picked one underlined in the brand teal; turns into a dropdown by itself when they don't fit.",
    examples: 5,
  },
  {
    slug: "note",
    name: "Note",
    description:
      "A line that explains the numbers: grey info or amber warning, as a box on the page, plain text inside a card, or quiet text with no icon, with an optional action.",
    examples: 6,
  },
  {
    slug: "filters",
    name: "Filters",
    description:
      "A page's whole Filter row: chips, + Filter with groups of fields, and a pop-up per group with a tab per field, search, is / is not and one Apply.",
    examples: 4,
  },
  {
    slug: "filter-chips",
    name: "Filter chips",
    description:
      "What the page is filtered to, one removable chip per filter, with Clear all; nothing when there are no filters. Filters builds on it.",
    examples: 5,
  },
  {
    slug: "stacked-bar",
    name: "Stacked bar",
    description:
      "How one whole splits into parts at one moment: one bar and a legend row per part with its count and share. Never a sum over days.",
    examples: 5,
  },
  {
    slug: "table-card",
    name: "Table card",
    description:
      "A small table in a card for rows read one by one (sitemaps): greyed gone rows, quiet and toned cells, columns that hide on narrow cards, Show all.",
    examples: 5,
  },
];

export function findComponent(slug: string): ComponentEntry | undefined {
  return COMPONENTS.find((c) => c.slug === slug);
}
