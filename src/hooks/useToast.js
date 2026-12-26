import { useState, useCallback, useEffect, useRef } from 'react';
let toastId = 0;

export const TOAST_DURATIONS = Object.freeze({
  default: 3000,
  undo: 6500,
});

export function useToast() {
  const [toasts, setToasts] = useState([]);
  const timers = useRef(new Map());

  const dismissToast = useCallback(id => {
    const timer = timers.current.get(id);
    if (timer) {
      clearTimeout(timer);
      timers.current.delete(id);
    }
    setToasts(prev => prev.filter(t => t.id !== id));
  }, []);

  const addToast = useCallback((message, optionsOrDuration = TOAST_DURATIONS.default) => {
    const options = typeof optionsOrDuration === 'number'
      ? { duration: optionsOrDuration }
      : (optionsOrDuration || {});
    const duration = Number.isFinite(options.duration) ? options.duration : TOAST_DURATIONS.default;
    const id = ++toastId;
    // With five on screen the oldest one leaves, but not one that still offers Undo.
    setToasts(prev => [...(prev.length < 5 ? prev : prev.filter(item => item !== (prev.find(toast => !toast.onAction) || prev[0]))), {
      id,
      message,
      actionLabel: options.actionLabel || '',
      onAction: typeof options.onAction === 'function' ? options.onAction : null,
    }]);
    const timer = setTimeout(() => {
      timers.current.delete(id);
      setToasts(prev => prev.filter(t => t.id !== id));
    }, duration);
    timers.current.set(id, timer);
    return id;
  }, []);

  useEffect(() => {
    const activeIds = new Set(toasts.map(toast => toast.id));
    for (const [id, timer] of timers.current.entries()) {
      if (!activeIds.has(id)) {
        clearTimeout(timer);
        timers.current.delete(id);
      }
    }
  }, [toasts]);

  useEffect(() => {
    const pending = timers.current;
    return () => {
      pending.forEach(clearTimeout);
      pending.clear();
    };
  }, []);

  return { toasts, addToast, dismissToast };
}
