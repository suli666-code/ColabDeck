import { describe, expect, it, vi } from 'vitest';
import { createStore } from '../src/store/createStore';

describe('createStore fine-grained state updates', () => {
  it('skips notifications when patch leaves values identical', () => {
    const store = createStore({ count: 0, label: 'idle' });
    const listener = vi.fn();
    const unsub = store.subscribe(listener);

    store.setState({ count: 0 });
    expect(listener).not.toHaveBeenCalled();

    store.setState({ count: 1 });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.getState().count).toBe(1);

    store.setState((prev) => ({ ...prev, label: 'running' }));
    expect(listener).toHaveBeenCalledTimes(2);
    expect(store.getState().label).toBe('running');

    unsub();
    store.setState({ count: 2 });
    expect(listener).toHaveBeenCalledTimes(2);
  });
});
