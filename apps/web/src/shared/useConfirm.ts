import { useEffect, useState } from 'react';

/** Two-step button: first press arms it for 3 seconds, second press confirms. */
export function useConfirm(onConfirm: () => void): { armed: boolean; press: () => void } {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const t = setTimeout(() => setArmed(false), 3000);
    return () => clearTimeout(t);
  }, [armed]);
  return {
    armed,
    press: () => {
      if (armed) {
        setArmed(false);
        onConfirm();
      } else setArmed(true);
    },
  };
}
