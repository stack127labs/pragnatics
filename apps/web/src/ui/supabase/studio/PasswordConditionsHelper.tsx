// From supabase/supabase apps/studio/components/interfaces/SignIn/PasswordConditionsHelper.tsx
// (see ../LICENSE). Kept: the look. Changed: the conditions are Pragnatics' own
// password rule (10 to 200 characters, packages/auth), passed in by the caller.

export type PasswordConditionsHelperProps = {
  password: string
  minLength: number
  maxLength: number
}

const PasswordConditionsHelper = ({
  password,
  minLength,
  maxLength,
}: PasswordConditionsHelperProps) => {
  return (
    <div className="text-sm">
      <PasswordCondition
        title={`${minLength} characters or more`}
        isMet={password.length >= minLength}
      />
      {password.length > maxLength && (
        <PasswordCondition title={`${maxLength} characters or less`} isMet={false} />
      )}
    </div>
  )
}

export default PasswordConditionsHelper

type PasswordConditionProps = {
  title: string
  isMet: boolean
}

const PasswordCondition = ({ title, isMet }: PasswordConditionProps) => {
  return (
    <div
      className={
        'flex items-center gap-1 space-x-1.5 transition duration-200 ' +
        (isMet ? 'text-foreground-light' : 'text-foreground-lighter')
      }
    >
      {isMet ? (
        <svg
          xmlns="http://www.w3.org/2000/svg"
          viewBox="0 0 24 24"
          fill="currentColor"
          className="w-4 h-4"
          aria-hidden
        >
          <path
            fillRule="evenodd"
            d="M2.25 12c0-5.385 4.365-9.75 9.75-9.75s9.75 4.365 9.75 9.75-4.365 9.75-9.75 9.75S2.25 17.385 2.25 12zm13.36-1.814a.75.75 0 10-1.22-.872l-3.236 4.53L9.53 12.22a.75.75 0 00-1.06 1.06l2.25 2.25a.75.75 0 001.14-.094l3.75-5.25z"
            clipRule="evenodd"
          />
        </svg>
      ) : (
        <svg
          xmlns="http://www.w3.org/2000/svg"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.5}
          viewBox="0 0 24 24"
          className="w-4 h-4"
          aria-hidden
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            d="M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0z"
          />
        </svg>
      )}

      <p className="text-sm">{title}</p>
    </div>
  )
}
