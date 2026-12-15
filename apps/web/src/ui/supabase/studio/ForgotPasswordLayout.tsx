// From supabase/supabase apps/studio/components/layouts/SignInLayout/ForgotPasswordLayout.tsx
// (see ../LICENSE). Kept: the layout and its classes. Changed: our mark and name
// instead of Supabase's logo; no Next.js or custom content; padding for the
// phone's safe areas.

import { PropsWithChildren, ReactNode } from 'react'

import { cn } from '../src/lib/utils/cn'

type ForgotPasswordLayoutProps = {
  heading?: string
  subheading?: ReactNode
  /** The app's mark and name, top left. */
  logo: ReactNode
  showHeadings?: boolean
  className?: string
}

export const ForgotPasswordLayout = ({
  heading,
  subheading,
  logo,
  showHeadings = true,
  className,
  children,
}: PropsWithChildren<ForgotPasswordLayoutProps>) => {
  return (
    <div
      className={cn(
        'min-h-screen flex-1 bg-studio flex flex-col gap-8 lg:gap-16 xl:gap-32',
        className
      )}
      style={{ paddingBottom: 'calc(var(--safe-bottom) + 2rem)' }}
    >
      <div
        className="sticky top-0 mx-auto w-full max-w-7xl px-8 pt-6 sm:px-6 lg:px-8"
        style={{ paddingTop: 'calc(var(--safe-top) + 1.5rem)' }}
      >
        <nav className="relative flex items-center justify-between sm:h-10">
          <div className="flex shrink-0 grow items-center lg:grow-0">
            <div className="flex w-full items-center justify-between md:w-auto">{logo}</div>
          </div>
        </nav>
      </div>

      <div className="flex flex-col justify-center items-center">
        <main className="max-w-[448px] w-full flex flex-col px-5">
          {showHeadings && (
            <div className="mb-6">
              <h1 className="text-2xl lg:text-3xl mt-8 mb-2">{heading}</h1>
              <h2 className="text-foreground-light text-sm">{subheading}</h2>
            </div>
          )}

          {children}
        </main>
      </div>
    </div>
  )
}
