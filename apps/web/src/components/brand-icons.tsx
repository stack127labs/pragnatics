// Brand logos from Simple Icons (`simple-icons`, CC0 1.0), imported one by one
// so only the logos used are bundled. Drawn in the current text colour.
// Search Console shows Google's "G" and Bing Webmaster Tools the Bing "b",
// which people know better than the tools' own icons. Simple Icons dropped
// Microsoft's logos in later versions, so the Bing path is copied from
// simple-icons 10.0.0 (icons/microsoftbing.svg, CC0 1.0). The logos are their
// owners' trademarks, shown only to name the service. Mediavine, Ezoic,
// Raptive, MGID, Sovrn and Freestar have no Simple Icons logo: they show
// their first letter (MGID "Mg", apart from Mediavine's "M") in a rounded
// square, drawn here. Google Ad Manager has none either: it shows Google's "G".
// The Pragnatics script shows the app's own mark (a rising line and a dot).

import type { SVGProps } from "react";
import {
  type SimpleIcon,
  siGithub,
  siGoogle,
  siGoogleadsense,
  siGoogleanalytics,
  siUmami,
} from "simple-icons";
import type { ConnectorType } from "../lib/api.ts";
import { BING_PATH } from "../lib/bing-path.ts";
import { MARK_LINE } from "./shell/brand.tsx";

type Props = SVGProps<SVGSVGElement> & { size?: number };

function BrandIcon({ icon, size = 20, ...props }: Props & { icon: Pick<SimpleIcon, "path"> }) {
  return (
    <svg aria-hidden viewBox="0 0 24 24" width={size} height={size} fill="currentColor" {...props}>
      <path d={icon.path} />
    </svg>
  );
}

export const GitHubIcon = (props: Props) => <BrandIcon icon={siGithub} {...props} />;

const CONNECTOR_ICONS: Record<
  ConnectorType,
  Pick<SimpleIcon, "path"> | { letter: string } | { mark: true }
> = {
  umami: siUmami,
  // Pragnatics' own script: the app's mark (components/shell/brand.tsx).
  pragnatics: { mark: true },
  ga4: siGoogleanalytics,
  gsc: siGoogle,
  bing: { path: BING_PATH },
  github: siGithub,
  adsense: siGoogleadsense,
  mediavine: { letter: "M" },
  ezoic: { letter: "E" },
  raptive: { letter: "R" },
  // Simple Icons has no Ad Manager logo: Google's "G", as for Search Console.
  gam: siGoogle,
  mgid: { letter: "Mg" },
  sovrn: { letter: "S" },
  freestar: { letter: "F" },
};

/** A service with no logo: its first letter in a rounded square, in the text colour. */
function LetterIcon({ letter, size = 20, ...props }: Props & { letter: string }) {
  return (
    <svg aria-hidden viewBox="0 0 24 24" width={size} height={size} fill="none" {...props}>
      <rect x="2" y="2" width="20" height="20" rx="5" stroke="currentColor" strokeWidth="2" />
      <text
        x="12"
        y="12.5"
        textAnchor="middle"
        dominantBaseline="central"
        fontSize={letter.length > 1 ? 10 : 13}
        fontWeight="700"
        fontFamily="inherit"
        fill="currentColor"
      >
        {letter}
      </text>
    </svg>
  );
}

/** The Pragnatics mark (BrandMark's line and dot), all in the text colour like the other logos. */
function MarkIcon({ size = 20, ...props }: Props) {
  return (
    <svg aria-hidden viewBox="11.75 3.25 100 100" width={size} height={size} {...props}>
      <polyline
        points={MARK_LINE}
        fill="none"
        stroke="currentColor"
        strokeWidth="11"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx="97" cy="27" r="12" fill="currentColor" />
    </svg>
  );
}

/** The logo of a connector's service. */
export function ConnectorIcon({ type, size = 18, ...props }: Props & { type: ConnectorType }) {
  const icon = CONNECTOR_ICONS[type];
  if ("mark" in icon) return <MarkIcon size={size} {...props} />;
  return "letter" in icon ? (
    <LetterIcon letter={icon.letter} size={size} {...props} />
  ) : (
    <BrandIcon icon={icon} size={size} {...props} />
  );
}
