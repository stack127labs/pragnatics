// The four website section pages' shared top (routes/site/*.tsx), so
// switching between Traffic, Search, Crawling and index and Revenue never
// moves the title or the controls:
//   SiteHeader   the page's title alone, with the range and Compare controls
//                on its right (ControlsHeader, as on every page with them);
//                without controls (a page with nothing to pick) the title
//                sits in the same place
//   PeriodLine   the period line ("Last 30 days, 9 Nov – 8 Dec vs the period
//                before") in the place the Traffic page's Filter row gives
//                it: right-aligned, one 26px line, under the header (beside
//                the Filter row from 56rem of page width). Its place is kept
//                with no words, so nothing under it moves.
// Both need an `@container` around them: the page.

import type { ReactNode, Ref } from "react";
import { ControlsHeader, type ControlsProps } from "../../routes/analytics/controls.tsx";
import { InfoTip } from "../report/InfoTip.tsx";

export function SiteHeader({
  title,
  headingRef,
  controls,
}: {
  title: string;
  /** Focus moves here when the last filter chip is removed (the Traffic page). */
  headingRef?: Ref<HTMLHeadingElement>;
  /** The range and Compare; null on a page with nothing to pick. */
  controls: ControlsProps | null;
}) {
  const heading = (
    <h1
      ref={headingRef}
      tabIndex={headingRef ? -1 : undefined}
      className="truncate text-2xl tracking-tight text-foreground outline-none"
    >
      {title}
    </h1>
  );
  if (!controls) return <header className="flex min-w-0 flex-col gap-1.5">{heading}</header>;
  return <ControlsHeader {...controls}>{heading}</ControlsHeader>;
}

/** The Filter row's grid (components/dashboard/Filters.tsx), so the line's x matches it. */
const rowClass =
  "grid grid-cols-1 items-start gap-x-6 gap-y-1 @min-[56rem]:grid-cols-[minmax(0,1fr)_24rem]";

export function PeriodLine({
  children,
  tip,
  tipLabel = "About these days",
}: {
  /** The words; null keeps the place empty. */
  children: string | null;
  /** Whose days these are, in an ⓘ after the line. */
  tip?: ReactNode;
  tipLabel?: string;
}) {
  return (
    <div className={rowClass}>
      <p
        title={children ?? undefined}
        className="m-0 flex min-h-[26px] min-w-0 items-center justify-end gap-1.5 text-xs leading-[26px] text-foreground-lighter @min-[56rem]:col-start-2"
      >
        <span className="min-w-0 truncate">{children}</span>
        {children && tip ? <InfoTip label={tipLabel}>{tip}</InfoTip> : null}
      </p>
    </div>
  );
}
