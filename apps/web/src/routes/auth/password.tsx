// A new password field with Studio's conditions list under it, which opens
// when the field is first focused (ResetPasswordForm in Supabase Studio).

import { type ChangeEvent, useState } from "react";
import { PASSWORD } from "../../lib/auth.ts";
import { cn } from "../../ui/supabase/src/lib/utils/cn.ts";
import PasswordConditionsHelper from "../../ui/supabase/studio/PasswordConditionsHelper.tsx";
import { PasswordField } from "./parts.tsx";

export const passwordError = (password: string) =>
  !password
    ? "Password is required"
    : password.length < PASSWORD.min
      ? `Use at least ${PASSWORD.min} characters`
      : password.length > PASSWORD.max
        ? `Use at most ${PASSWORD.max} characters`
        : false;

export function NewPassword({
  label = "Password",
  value,
  onChange,
  error,
  disabled,
  maxLength,
  autoFocus,
}: {
  label?: string;
  value: string;
  onChange: (e: ChangeEvent<HTMLInputElement>) => void;
  error?: string;
  disabled?: boolean;
  maxLength?: number;
  autoFocus?: boolean;
}) {
  const [showConditions, setShowConditions] = useState(false);
  return (
    <PasswordField
      label={label}
      autoComplete="new-password"
      value={value}
      onChange={onChange}
      onFocus={() => setShowConditions(true)}
      error={error}
      disabled={disabled}
      maxLength={maxLength}
      autoFocus={autoFocus}
      after={
        <div
          className={cn(
            showConditions ? "max-h-[500px]" : "max-h-0",
            "transition-all duration-400 overflow-y-hidden",
          )}
        >
          <PasswordConditionsHelper
            password={value}
            minLength={PASSWORD.min}
            maxLength={PASSWORD.max}
          />
        </div>
      }
    />
  );
}
