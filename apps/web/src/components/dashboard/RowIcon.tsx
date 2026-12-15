// A list row's mark (lib/source-icons.ts): a flag, a brand logo or a plain
// glyph, 16px, in the muted text colour, hidden from screen readers (the
// row's name says what it is). `space` keeps an empty 16px place.

import {
  AppWindow,
  Cpu,
  Ellipsis,
  Gamepad2,
  Globe,
  Grid2x2,
  Laptop,
  Link,
  Link2Off,
  type LucideIcon,
  Mail,
  Megaphone,
  Monitor,
  MonitorSmartphone,
  Search,
  Share2,
  Smartphone,
  Sparkles,
  Tablet,
  Tv,
  Watch,
} from "lucide-react";
import type { Glyph, RowMark } from "../../lib/source-icons.ts";

const GLYPHS: Record<Glyph, LucideIcon> = {
  direct: Link2Off,
  search: Search,
  social: Share2,
  referral: Link,
  email: Mail,
  paid: Megaphone,
  ai: Sparkles,
  other: Ellipsis,
  site: Globe,
  browser: AppWindow,
  windows: Grid2x2,
  system: Cpu,
  desktop: Monitor,
  laptop: Laptop,
  mobile: Smartphone,
  tablet: Tablet,
  tv: Tv,
  console: Gamepad2,
  wearable: Watch,
  device: MonitorSmartphone,
};

export function RowIcon({ mark }: { mark: RowMark }) {
  if (mark.kind === "space") return <span aria-hidden className="block size-4 shrink-0" />;
  if (mark.kind === "flag")
    return (
      <span aria-hidden className="block w-4 shrink-0 text-center text-sm leading-none">
        {mark.flag}
      </span>
    );
  if (mark.kind === "brand")
    return (
      <svg
        aria-hidden
        viewBox="0 0 24 24"
        className="block size-[15px] shrink-0 text-foreground-light"
        fill="currentColor"
      >
        <path d={mark.path} />
      </svg>
    );
  const Icon = GLYPHS[mark.glyph];
  return (
    <Icon aria-hidden className="block size-4 shrink-0 text-foreground-light" strokeWidth={1.75} />
  );
}
