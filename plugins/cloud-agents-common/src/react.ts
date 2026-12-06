import { useCallback, useEffect, useRef, useState } from 'react';

export interface Loadable<T> {
  value: T | undefined;
  error: Error | undefined;
  loading: boolean;
  reload(): void;
}

export function useLoad<T>(load: () => Promise<T>): Loadable<T> {
  const [state, setState] = useState<{
    value?: T;
    error?: Error;
    loading: boolean;
  }>({ loading: true });
  const requestId = useRef(0);

  const run = useCallback(() => {
    const id = ++requestId.current;
    setState(s => ({ ...s, loading: true }));
    load().then(
      value => {
        if (requestId.current === id) {
          setState({ value, loading: false });
        }
      },
      error => {
        if (requestId.current === id) {
          setState(s => ({
            value: s.value,
            error: error as Error,
            loading: false,
          }));
        }
      },
    );
  }, [load]);

  useEffect(() => {
    run();
    return () => {
      requestId.current += 1;
    };
  }, [run]);

  return {
    value: state.value,
    error: state.error,
    loading: state.loading,
    reload: run,
  };
}
