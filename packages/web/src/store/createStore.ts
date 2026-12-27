import { useRef, useSyncExternalStore } from 'react';

export type Listener = () => void;

export interface StoreApi<T> {
  getState: () => T;
  setState: (partial: Partial<T> | ((state: T) => Partial<T> | T)) => void;
  subscribe: (listener: Listener) => () => void;
}

export function createStore<T extends object>(initialState: T): StoreApi<T> {
  let state = initialState;
  const listeners = new Set<Listener>();

  const getState = (): T => state;

  const setState = (partial: Partial<T> | ((prev: T) => Partial<T> | T)): void => {
    const nextPartial = typeof partial === 'function' ? partial(state) : partial;
    if (Object.is(nextPartial, state)) return;
    const nextState = Object.assign({}, state, nextPartial) as T;

    let changed = false;
    const keys = Object.keys(nextPartial) as Array<keyof T>;
    for (const key of keys) {
      if (!Object.is(state[key], nextState[key])) {
        changed = true;
        break;
      }
    }
    if (!changed) return;

    state = nextState;
    for (const listener of listeners) {
      listener();
    }
  };

  const subscribe = (listener: Listener): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  return { getState, setState, subscribe };
}

export function useStoreSelector<T extends object, S>(
  store: StoreApi<T>,
  selector: (state: T) => S,
  equalityFn: (a: S, b: S) => boolean = Object.is,
): S {
  const cacheRef = useRef<{ state: T; selector: typeof selector; value: S } | null>(null);

  const getSnapshot = (): S => {
    const state = store.getState();
    const cached = cacheRef.current;
    // A selector can capture a different runtime even when the store is unchanged.
    if (cached?.state === state && cached.selector === selector) return cached.value;
    const next = selector(state);
    const value = cached && equalityFn(cached.value, next) ? cached.value : next;
    cacheRef.current = { state, selector, value };
    return value;
  };

  return useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot);
}
