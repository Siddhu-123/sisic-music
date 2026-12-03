import { useState, useCallback, useEffect, useRef } from 'react';
let toastId = 0;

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

  const addToast = useCallback((message, optionsOrDuration = 3000) => {
    const options = typeof optionsOrDuration === 'number'
      ? { duration: optionsOrDuration }
      : (optionsOrDuration || {});
    const duration = Number.isFinite(options.duration) ? options.duration : 3000;
    const id = ++toastId;
    setToasts(prev => [...prev.slice(-4), {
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
    const pending = timers.current;
    return () => {
      pending.forEach(clearTimeout);
      pending.clear();
    };
  }, []);

  return { toasts, addToast, dismissToast };
}
