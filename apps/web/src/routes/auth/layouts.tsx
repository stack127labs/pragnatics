// The two layouts of the signed-out screens.
//
// AuthSplitLayout (sign in, setup, change password): the form on the left,
// and from lg up a still, faded piece of a made-up dashboard on the right.
// AuthCardLayout (approve an app, signed-out Not found): the mark centred at
// the top and one card in the middle of a faint dot grid.
//
// Both keep room for the phone's safe areas (--safe-top, --safe-bottom).
//
// Both centre the form on the screen, but without a form error in it
// (FormError, marked [data-form-error], under the form's button): when an
// error appears, it only adds to the bottom, and the fields and buttons above
// it keep their exact place.

import {
  type CSSProperties,
  type PropsWithChildren,
  type ReactNode,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

interface AuthLayoutProps {
  heading: string;
  subheading: ReactNode;
  /** The app's mark and name. */
  logo: ReactNode;
  /** Under the form. */
  footer?: ReactNode;
}

/**
 * The space above a centred block: half of what the screen has left (the
 * screen's height less `around`, a CSS length) beside the block, never less
 * than nothing. The block is measured without the form errors in it (and the
 * gap before each), plus the height of the `extra` element (a footer).
 */
function useCentredTop(around: string) {
  const block = useRef<HTMLDivElement>(null);
  const extra = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState<number | null>(null);
  useLayoutEffect(() => {
    const element = block.current;
    if (!element) return;
    const measure = () => {
      let h = element.getBoundingClientRect().height;
      for (const error of element.querySelectorAll<HTMLElement>("[data-form-error]")) {
        const parent = error.parentElement;
        const gap = parent ? Number.parseFloat(getComputedStyle(parent).rowGap) || 0 : 0;
        h -= error.getBoundingClientRect().height + gap;
      }
      h += extra.current?.getBoundingClientRect().height ?? 0;
      setHeight(Math.round(h * 100) / 100);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    if (extra.current) observer.observe(extra.current);
    return () => observer.disconnect();
  }, []);
  const top: CSSProperties = {
    flexShrink: 0,
    height: height === null ? 0 : `max(0px, calc((100vh - ${around} - ${height}px) / 2))`,
  };
  return { block, extra, top };
}

export function AuthSplitLayout({
  heading,
  subheading,
  logo,
  footer,
  children,
}: PropsWithChildren<AuthLayoutProps>) {
  // Around the column: the main area's padding (below), and the footer.
  const { block, extra, top } = useCentredTop("var(--safe-top) - var(--safe-bottom) - 6rem");
  return (
    <div className="relative flex min-h-screen flex-col bg-alternative">
      <div
        className="absolute top-0 z-10 mx-auto mt-6 w-full px-8 sm:px-6 lg:px-8"
        style={{ paddingTop: "var(--safe-top)" }}
      >
        <nav className="relative flex items-center sm:h-10">{logo}</nav>
      </div>

      <div className="flex h-full flex-1">
        <main
          className="flex flex-1 shrink-0 flex-col items-center border-default bg-studio px-5 lg:min-w-[30rem] lg:border-r lg:shadow-lg"
          style={{
            paddingTop: "calc(var(--safe-top) + 4rem)",
            paddingBottom: "calc(var(--safe-bottom) + 2rem)",
          }}
        >
          <div className="flex w-[330px] flex-1 flex-col sm:w-[384px]">
            <div aria-hidden style={top} />
            <div ref={block}>
              <div className="mb-10">
                <h1 className="mt-8 mb-2 text-2xl lg:text-3xl [overflow-wrap:anywhere]">
                  {heading}
                </h1>
                <h2 className="text-sm text-foreground-light">{subheading}</h2>
              </div>

              {children}
            </div>
          </div>

          {footer && (
            <div
              ref={extra}
              className="text-balance text-center text-xs text-foreground-lighter sm:mx-auto sm:max-w-sm"
            >
              {footer}
            </div>
          )}
        </main>

        <aside
          aria-hidden
          inert
          className="pointer-events-none relative hidden flex-1 shrink basis-1/4 select-none overflow-hidden lg:block"
        >
          <ProductPreview />
        </aside>
      </div>
    </div>
  );
}

/** A very faint dot grid, a few percent of the text colour, in both themes. */
const dotGrid: CSSProperties = {
  backgroundImage:
    "radial-gradient(color-mix(in srgb, var(--color-foreground) 9%, transparent) 1px, transparent 1.5px)",
  backgroundSize: "20px 20px",
};

export function AuthCardLayout({
  heading,
  subheading,
  logo,
  footer,
  children,
}: PropsWithChildren<AuthLayoutProps>) {
  // Around the card and its footer: the page's padding, the logo, and main's padding.
  const { block, top } = useCentredTop("var(--safe-top) - var(--safe-bottom) - 11rem");
  return (
    <div
      className="flex min-h-screen flex-col items-center bg-studio px-4"
      style={{
        ...dotGrid,
        paddingTop: "calc(var(--safe-top) + 1.5rem)",
        paddingBottom: "calc(var(--safe-bottom) + 2rem)",
      }}
    >
      <div className="flex h-10 items-center justify-center">{logo}</div>

      <main className="flex w-full flex-1 flex-col items-center py-10">
        <div aria-hidden style={top} />
        <div ref={block} className="flex w-full flex-col items-center">
          <div className="w-full max-w-[448px] rounded-lg border border-default bg-surface-100 px-5 py-6 shadow-lg sm:p-8">
            <div className="mb-8">
              <h1 className="mb-2 text-2xl [overflow-wrap:anywhere]">{heading}</h1>
              <h2 className="text-sm text-foreground-light">{subheading}</h2>
            </div>

            {children}
          </div>

          {footer && (
            <div className="mt-6 max-w-sm text-balance text-center text-xs text-foreground-lighter">
              {footer}
            </div>
          )}
        </div>
      </main>
    </div>
  );
}

// ---------------------------------------------------------------------------
// The preview: made-up round numbers, no real data, no site's name.
// ---------------------------------------------------------------------------

const TILES = [
  { label: "Visitors", value: "48,210" },
  { label: "Pageviews", value: "131,500" },
  { label: "Search clicks", value: "9,804" },
  { label: "Revenue", value: "$1,240" },
];

/** Thirty days, made up: a weekly rhythm on a slow rise. Percent of the chart's height. */
const BARS = [
  44, 52, 55, 50, 47, 33, 30, 46, 56, 58, 53, 51, 36, 34, 50, 60, 63, 57, 55, 39, 37, 55, 66, 70,
  64, 60, 43, 41, 62, 74,
];

/** Across the side: in quickly at the left, out into the page well before the right edge. */
const fadeSides = "linear-gradient(to right, transparent, #000 5%, #000 55%, transparent 97%)";
/** Down the preview: out into the page under the chart. */
const fadeDown = "linear-gradient(to bottom, #000 45%, transparent 96%)";

/** A still piece of the dashboard, in its look: Quick glance tiles over a bar chart. */
function ProductPreview() {
  return (
    <div className="absolute inset-0" style={{ maskImage: fadeSides, WebkitMaskImage: fadeSides }}>
      <div
        className="absolute top-1/2 left-16 w-[880px] -translate-y-[45%] overflow-hidden rounded-lg border border-default bg-surface-100 shadow-lg"
        style={{ rotate: "-3deg", maskImage: fadeDown, WebkitMaskImage: fadeDown }}
      >
        <div className="grid grid-cols-4 gap-px border-b border-default bg-border">
          {TILES.map((tile, i) => (
            <div
              key={tile.label}
              className={
                i === 0
                  ? "relative flex flex-col gap-1 bg-surface-200 p-3 after:absolute after:inset-x-0 after:top-0 after:h-0.5 after:bg-brand"
                  : "flex flex-col gap-1 bg-surface-100 p-3"
              }
            >
              <span className="text-xs leading-4 text-foreground-light">{tile.label}</span>
              <span className="tabular text-[22px] leading-7 tracking-tight text-foreground">
                {tile.value}
              </span>
            </div>
          ))}
        </div>
        <div className="relative mx-4 mt-6 mb-4 h-[300px]">
          {[0, 1, 2, 3].map((line) => (
            <div
              key={line}
              className="absolute inset-x-0 border-t border-dashed border-default"
              style={{ top: `${line * 25}%` }}
            />
          ))}
          <div className="absolute inset-x-0 bottom-0 border-t border-default" />
          <div className="absolute inset-0 flex items-end gap-[3px]">
            {BARS.map((height, i) => (
              <div
                // biome-ignore lint/suspicious/noArrayIndexKey: a fixed list that never changes
                key={i}
                className="flex-1 rounded-t-[2px]"
                style={{ height: `${height}%`, background: "var(--chart-1)" }}
              />
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
