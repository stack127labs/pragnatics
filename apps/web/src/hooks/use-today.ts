// Today (YYYY-MM-DD) in a time zone, checked once a minute so pages left open
// past midnight roll over without re-rendering every minute during the day.

import { useEffect, useState } from "react";
import { todayIn } from "../lib/date-range.ts";

export function useToday(timeZone: string): string {
  const [day, setDay] = useState(() => todayIn(timeZone));
  useEffect(() => {
    setDay(todayIn(timeZone));
    const timer = setInterval(() => {
      const next = todayIn(timeZone);
      setDay((prev) => (prev === next ? prev : next));
    }, 60_000);
    return () => clearInterval(timer);
  }, [timeZone]);
  return day;
}
