import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SURFACE_ENTRANCE_MS } from '@/shared/constants';

/**
 * A session row's options menu fetches the provider's session id when it
 * opens. The reply re-renders the menu, so the request waits until the menu
 * has grown in; the copy row reads as loading from the first frame, so the
 * menu does not change while it animates.
 */

const providerSessionId = vi.fn();

vi.mock('@/shared/api', () => ({
  api: { providerSessionId: (...args: unknown[]) => providerSessionId(...args) },
}));

const { useProviderSessionIdCopy } = await import('@/modules/sidebar/hooks/useProviderSessionIdCopy');

describe('useProviderSessionIdCopy', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    providerSessionId.mockReset();
    providerSessionId.mockResolvedValue({ ok: true, json: async () => ({ data: { sessionId: 'native-id' } }) });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows loading at once and sends the request only once the menu has grown in', async () => {
    const { result } = renderHook(() => useProviderSessionIdCopy('s1', 'Claude'));

    act(() => result.current.setOptionsOpen(true));
    expect(result.current.copyState).toBe('loading');
    expect(providerSessionId).not.toHaveBeenCalled();

    act(() => { vi.advanceTimersByTime(SURFACE_ENTRANCE_MS - 1); });
    expect(providerSessionId).not.toHaveBeenCalled();

    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(providerSessionId).toHaveBeenCalledWith('s1');
    expect(result.current.copyState).toBe('idle');
    expect(result.current.copyLabel).toBe('Copy Claude session ID');
  });

  it('sends nothing for a menu closed before it finished opening', () => {
    const { result } = renderHook(() => useProviderSessionIdCopy('s1', 'Claude'));

    act(() => result.current.setOptionsOpen(true));
    act(() => result.current.setOptionsOpen(false));
    act(() => { vi.advanceTimersByTime(SURFACE_ENTRANCE_MS * 2); });

    expect(providerSessionId).not.toHaveBeenCalled();
    expect(result.current.copyState).toBe('idle');
  });

  it('sends nothing for a row removed while its menu was opening', () => {
    const { result, unmount } = renderHook(() => useProviderSessionIdCopy('s1', 'Claude'));

    act(() => result.current.setOptionsOpen(true));
    unmount();
    vi.advanceTimersByTime(SURFACE_ENTRANCE_MS * 2);

    expect(providerSessionId).not.toHaveBeenCalled();
  });
});
