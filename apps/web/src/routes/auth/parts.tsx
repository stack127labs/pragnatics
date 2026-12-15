// Parts the sign-in screens share, after Supabase Studio's sign-in forms
// (apps/studio/components/interfaces/SignIn): label above the field, the
// message under it, a show/hide button inside password fields, and a large
// full-width primary button.

import { CircleAlert, EyeIcon, EyeOffIcon } from "lucide-react";
import { type ComponentProps, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { BrandMark, Wordmark } from "../../components/shell/brand.tsx";
import { screenTitle } from "../../lib/auth.ts";
import { Button } from "../../ui/supabase/src/components/Button/Button.tsx";
import {
  Alert,
  AlertDescription,
  AlertTitle,
} from "../../ui/supabase/src/components/shadcn/ui/alert.tsx";
import { Input } from "../../ui/supabase/src/components/shadcn/ui/input.tsx";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";

/** The app's mark and name, top left on every sign-in screen. */
export function Logo() {
  return (
    <span className="flex items-center gap-2">
      <BrandMark />
      <Wordmark className="text-base" />
    </span>
  );
}

export function useTitle(title: string) {
  useEffect(() => {
    document.title = screenTitle(title);
  }, [title]);
}

/** 16px text on phones, so iOS does not zoom into the field; Supabase's 14px from md up. */
const fieldText = "text-base md:text-sm";

interface FieldProps extends Omit<ComponentProps<typeof Input>, "id"> {
  label: string;
  /** Shown under the field when there is no error. */
  description?: ReactNode;
  error?: string;
  /** Right of the label, like Studio's "Forgot password?". */
  labelAside?: ReactNode;
  /** Extra content under the field (the password conditions). */
  after?: ReactNode;
  /**
   * The longest usual message that may come under the field later (an
   * answer from the server once the field is left): its space is kept from
   * the start, and the message never takes more (a longer one scrolls), so
   * the message appearing moves nothing below the field.
   */
  reserve?: string;
}

function FieldShell({
  id,
  label,
  description,
  error,
  labelAside,
  after,
  reserve,
  children,
}: Omit<FieldProps, "size"> & { id: string; children: ReactNode }) {
  const message = error ? (
    <p id={`${id}-message`} className="text-sm text-destructive">
      {error}
    </p>
  ) : description ? (
    <p id={`${id}-message`} className="text-sm text-foreground-lighter leading-normal">
      {description}
    </p>
  ) : null;
  return (
    <div className="flex flex-col gap-2 text-sm">
      <div className="flex items-center justify-between gap-2">
        <label htmlFor={id} className="text-foreground leading-normal">
          {label}
        </label>
        {labelAside}
      </div>
      {children}
      {reserve ? (
        // Only the invisible copy of the reserved text sizes the box; the
        // message sits on top of it. A longer message (a long host name in a
        // blocked or network error) scrolls inside the box instead of making
        // it taller, so nothing below ever moves.
        <div className="relative">
          <p aria-hidden="true" className="invisible text-sm leading-normal">
            {reserve}
          </p>
          <div
            className={cn("absolute inset-0 [overflow-wrap:anywhere]", error && "overflow-y-auto")}
          >
            {message}
          </div>
        </div>
      ) : (
        message
      )}
      {after}
    </div>
  );
}

export function Field({
  label,
  description,
  error,
  labelAside,
  after,
  reserve,
  className,
  ...input
}: FieldProps) {
  const id = useId();
  return (
    <FieldShell {...{ id, label, description, error, labelAside, after, reserve }}>
      <Input
        id={id}
        aria-invalid={error ? true : undefined}
        aria-describedby={error || description ? `${id}-message` : undefined}
        className={cn(fieldText, className)}
        {...input}
      />
    </FieldShell>
  );
}

export function PasswordField({
  label,
  description,
  error,
  labelAside,
  after,
  className,
  secretName = "password",
  ...input
}: Omit<FieldProps, "type"> & {
  /** Named in the show/hide button: "Show password", "Show token". */
  secretName?: string;
}) {
  const id = useId();
  const [hidden, setHidden] = useState(true);
  return (
    <FieldShell {...{ id, label, description, error, labelAside, after }}>
      <div className="relative">
        <Input
          id={id}
          type={hidden ? "password" : "text"}
          placeholder="••••••••"
          aria-invalid={error ? true : undefined}
          aria-describedby={error || description ? `${id}-message` : undefined}
          className={cn(fieldText, "pr-10", className)}
          {...input}
        />
        <Button
          title={`${hidden ? "Show" : "Hide"} ${secretName}`}
          aria-label={`${hidden ? "Show" : "Hide"} ${secretName}`}
          className="absolute right-1 top-1 px-1.5"
          icon={hidden ? <EyeIcon /> : <EyeOffIcon />}
          disabled={input.disabled}
          onClick={() => setHidden((h) => !h)}
        />
      </div>
    </FieldShell>
  );
}

/**
 * A form-level error (wrong password, expired link), under the form's button.
 * The layouts centre the page without it, so it appearing moves nothing above
 * it. `above`: shown above the content instead, and centred with it.
 */
export function FormError({
  title,
  message,
  above = false,
}: {
  title: string;
  message: string | null;
  above?: boolean;
}) {
  const box = useRef<HTMLDivElement>(null);
  // Under the button it can be below the screen on a phone: bring it into view.
  useEffect(() => {
    if (message) box.current?.scrollIntoView?.({ block: "nearest" });
  }, [message]);
  if (!message) return null;
  return (
    <div ref={box} data-form-error={above ? undefined : ""}>
      <Alert variant="destructive">
        <CircleAlert />
        <AlertTitle>{title}</AlertTitle>
        <AlertDescription>{message}</AlertDescription>
      </Alert>
    </div>
  );
}

/** The screen's main button: Studio's large, full-width primary. */
export function SubmitButton({ loading, children }: { loading: boolean; children: ReactNode }) {
  return (
    <Button variant="primary" block type="submit" size="large" loading={loading}>
      {children}
    </Button>
  );
}

/** Studio-style footer line: "Have an account? Sign in". */
export function FooterLine({ text, children }: { text: string; children: ReactNode }) {
  return (
    <p className="text-sm text-center text-foreground-light">
      {text}{" "}
      <span className="[&_a]:underline [&_a]:text-foreground [&_a:hover]:text-foreground-light">
        {children}
      </span>
    </p>
  );
}

/** A quick check before sending: the messages shown under each field. */
export function check(rules: Record<string, string | false>) {
  const errors: Record<string, string> = {};
  for (const [name, message] of Object.entries(rules)) if (message) errors[name] = message;
  return errors;
}

/**
 * The email rule Better Auth's sign-in uses (zod 4's z.email(), copied from
 * zod/v4/core/regexes.js). The server checks it too (packages/auth,
 * people.ts); an email it refuses could never sign in.
 */
const EMAIL =
  /^(?:[A-Za-z0-9_'+-]+\.)*[A-Za-z0-9_'+-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9-]*\.)+[A-Za-z]{2,}$/;

export const emailError = (email: string) =>
  !email.trim() ? "Email is required" : !EMAIL.test(email.trim()) ? "Must be a valid email" : false;
