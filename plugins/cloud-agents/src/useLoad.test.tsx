import { useCallback } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { useLoad } from '@alaborderie/plugin-cloud-agents-common/react';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('useLoad', () => {
  it('loads a value, reloads on demand, and preserves the last value on error', async () => {
    const load = jest
      .fn<Promise<string>, []>()
      .mockResolvedValueOnce('first')
      .mockRejectedValueOnce(new Error('boom'));

    const { result } = renderHook(() => useLoad(load));
    expect(result.current.loading).toBe(true);

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.value).toBe('first');
    expect(result.current.error).toBeUndefined();

    act(() => {
      result.current.reload();
    });

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.value).toBe('first');
    expect(result.current.error?.message).toBe('boom');
  });

  it('ignores stale responses when a newer load starts', async () => {
    const first = deferred<string>();
    const second = deferred<string>();

    const { result, rerender } = renderHook(
      ({ index }) => {
        const load = useCallback(
          () => (index === 0 ? first.promise : second.promise),
          [index],
        );
        return useLoad(load);
      },
      { initialProps: { index: 0 } },
    );

    rerender({ index: 1 });

    await act(async () => {
      second.resolve('second');
      await second.promise;
    });
    expect(result.current.value).toBe('second');

    await act(async () => {
      first.resolve('first');
      await first.promise;
    });
    expect(result.current.value).toBe('second');
  });
});
