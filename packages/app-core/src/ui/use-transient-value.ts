import { useEffect, useState } from 'react'

/** Expire feedback and its action together, restarting the timer on replacement. */
export function useTransientValue<T>(duration = 6000) {
  const [value, setValue] = useState<T>()
  useEffect(() => {
    if (value === undefined) return
    const timer = setTimeout(() => setValue(current => current === value ? undefined : current), duration)
    return () => clearTimeout(timer)
  }, [value, duration])
  return [value, setValue] as const
}
