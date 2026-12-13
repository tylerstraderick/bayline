import { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';

// One-shot status message shown after a navigation, like the PHP app's flash()/redirect() pair.
// The message travels in the router's location state, so it disappears on the next navigation.
// For errors on the current page, render them inline instead.

export interface FlashMessage {
  type: 'success' | 'error';
  message: string;
}

/** navigateWithFlash('/customers/3', 'success', 'Customer saved.') */
export function useNavigateWithFlash() {
  const navigate = useNavigate();
  return (to: string, type: FlashMessage['type'], message: string) =>
    navigate(to, { state: { flash: { type, message } satisfies FlashMessage } });
}

/** Renders the flash carried by the current location. Place once in each page layout. */
export function FlashOutlet() {
  const location = useLocation();
  const flash = (location.state as { flash?: FlashMessage } | null)?.flash;
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);

  useEffect(() => {
    if (!flash) return;
    const timer = window.setTimeout(() => setDismissedKey(location.key), 6000);
    return () => window.clearTimeout(timer);
  }, [flash, location.key]);

  if (!flash || dismissedKey === location.key) return null;
  return (
    <div className={`flash ${flash.type}`} role="status" onClick={() => setDismissedKey(location.key)}>
      {flash.message}
    </div>
  );
}

/** An in-page status message (for actions that don't navigate). Render `notice` once; call `show()` to set it. */
export function useNotice() {
  const [current, setCurrent] = useState<FlashMessage | null>(null);
  useEffect(() => {
    if (!current) return;
    const timer = window.setTimeout(() => setCurrent(null), 6000);
    return () => window.clearTimeout(timer);
  }, [current]);
  const notice = current ? (
    <div className={`flash ${current.type}`} role="status" onClick={() => setCurrent(null)}>
      {current.message}
    </div>
  ) : null;
  return { notice, show: (message: string, type: FlashMessage['type'] = 'success') => setCurrent({ type, message }) };
}
