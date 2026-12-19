import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useLoad } from "./ui";

/**
 * `useLoad` is what every tab reads its data through. When the asset (or any other dependency) changes
 * while a request is still on the wire, the answer to the old request must not land on the new view.
 * These tests hold each request open by hand, so the order in which they settle is the order written
 * here and nothing depends on timing.
 */

interface Request<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

function request<T>(): Request<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** A `load` function that hands out one open request per call, in call order. */
function loader() {
  const requests: Array<Request<string>> = [];
  const load = vi.fn(() => {
    const next = request<string>();
    requests.push(next);
    return next.promise;
  });
  return { load, requests };
}

/** `useLoad` reading from `load`, with the asset id as its only dependency. */
function mount(load: () => Promise<string>, id = "A") {
  return renderHook(({ id }) => useLoad(load, [id]), { initialProps: { id } });
}

/** Settles a request inside `act`, so React applies the resulting state before the next line runs. */
async function settle(fn: () => void) {
  await act(async () => {
    fn();
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("useLoad", () => {
  it("starts loading, with no data and no error", () => {
    const { load } = loader();
    const { result } = mount(load);
    expect(result.current).toMatchObject({ data: undefined, error: undefined, loading: true });
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("returns the data and stops loading when the request resolves", async () => {
    const { load, requests } = loader();
    const { result } = mount(load);
    await settle(() => requests[0]!.resolve("from A"));
    expect(result.current).toMatchObject({ data: "from A", error: undefined, loading: false });
  });

  it("returns the message and stops loading when the request rejects", async () => {
    const { load, requests } = loader();
    const { result } = mount(load);
    await settle(() => requests[0]!.reject(new Error("The server said no")));
    expect(result.current).toMatchObject({ data: undefined, error: "The server said no", loading: false });
  });

  it("does not ask again when it renders again with the same dependencies", () => {
    const { load } = loader();
    const { rerender } = mount(load);
    rerender({ id: "A" });
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("asks again when a dependency changes", () => {
    const { load } = loader();
    const { rerender } = mount(load);
    rerender({ id: "B" });
    expect(load).toHaveBeenCalledTimes(2);
  });

  describe("when the dependencies change while the first request is still open", () => {
    it("shows the data of the newer request when the newer one answers first and the older one answers later", async () => {
      const { load, requests } = loader();
      const { result, rerender } = mount(load);
      rerender({ id: "B" });

      await settle(() => requests[1]!.resolve("from B"));
      expect(result.current).toMatchObject({ data: "from B", loading: false });

      await settle(() => requests[0]!.resolve("from A"));
      expect(result.current).toMatchObject({ data: "from B", error: undefined, loading: false });
    });

    it("keeps the newer data and no error when the older request fails late", async () => {
      const { load, requests } = loader();
      const { result, rerender } = mount(load);
      rerender({ id: "B" });

      await settle(() => requests[1]!.resolve("from B"));
      await settle(() => requests[0]!.reject(new Error("A timed out")));
      expect(result.current).toMatchObject({ data: "from B", error: undefined, loading: false });
    });

    it("ignores the older answer even while the newer request is still open, and keeps loading", async () => {
      const { load, requests } = loader();
      const { result, rerender } = mount(load);
      rerender({ id: "B" });

      await settle(() => requests[0]!.resolve("from A"));
      expect(result.current).toMatchObject({ data: undefined, error: undefined, loading: true });

      await settle(() => requests[1]!.resolve("from B"));
      expect(result.current).toMatchObject({ data: "from B", loading: false });
    });

    it("ignores an older failure while the newer request is still open, and keeps loading", async () => {
      const { load, requests } = loader();
      const { result, rerender } = mount(load);
      rerender({ id: "B" });

      await settle(() => requests[0]!.reject(new Error("A timed out")));
      expect(result.current).toMatchObject({ data: undefined, error: undefined, loading: true });

      await settle(() => requests[1]!.resolve("from B"));
      expect(result.current).toMatchObject({ data: "from B", error: undefined, loading: false });
    });

    it("shows the newer request's failure, and the older answer arriving afterwards does not replace it", async () => {
      const { load, requests } = loader();
      const { result, rerender } = mount(load);
      rerender({ id: "B" });

      await settle(() => requests[1]!.reject(new Error("B failed")));
      await settle(() => requests[0]!.resolve("from A"));
      expect(result.current).toMatchObject({ data: undefined, error: "B failed", loading: false });
    });

    it("keeps only the last request when the dependencies change twice", async () => {
      const { load, requests } = loader();
      const { result, rerender } = mount(load);
      rerender({ id: "B" });
      rerender({ id: "C" });
      expect(load).toHaveBeenCalledTimes(3);

      await settle(() => requests[2]!.resolve("from C"));
      await settle(() => requests[0]!.resolve("from A"));
      await settle(() => requests[1]!.resolve("from B"));
      expect(result.current).toMatchObject({ data: "from C", error: undefined, loading: false });
    });

    it("clears an earlier error once the newer request succeeds", async () => {
      const { load, requests } = loader();
      const { result, rerender } = mount(load);
      await settle(() => requests[0]!.reject(new Error("A failed")));
      expect(result.current.error).toBe("A failed");

      rerender({ id: "B" });
      await settle(() => requests[1]!.resolve("from B"));
      expect(result.current).toMatchObject({ data: "from B", error: undefined, loading: false });
    });
  });

  describe("reload", () => {
    it("asks again with the same dependencies", async () => {
      const { load, requests } = loader();
      const { result } = mount(load);
      await settle(() => requests[0]!.resolve("first"));

      act(() => result.current.reload());
      expect(load).toHaveBeenCalledTimes(2);
      expect(result.current.loading).toBe(true);

      await settle(() => requests[1]!.resolve("second"));
      expect(result.current).toMatchObject({ data: "second", loading: false });
    });

    it("keeps the answer of the reload when the request it replaced answers later", async () => {
      const { load, requests } = loader();
      const { result } = mount(load);

      act(() => result.current.reload());
      await settle(() => requests[1]!.resolve("second"));
      await settle(() => requests[0]!.resolve("first"));
      expect(result.current).toMatchObject({ data: "second", error: undefined, loading: false });
    });

    it("has the same identity on every render, so it is safe in an effect's dependencies", () => {
      const { load } = loader();
      const { result, rerender } = mount(load);
      const first = result.current.reload;
      rerender({ id: "B" });
      expect(result.current.reload).toBe(first);
    });

    it("keeps previous data during reload and failing reload, clears error on next success, and preserves reload identity", async () => {
      const { load, requests } = loader();
      const { result } = mount(load);
      const reloadRef = result.current.reload;

      // 1. Initial load: loading true, no data, no error
      expect(result.current).toMatchObject({ loading: true, data: undefined, error: undefined });

      // 2. First success: loading false, data set
      await settle(() => requests[0]!.resolve("first"));
      expect(result.current).toMatchObject({ loading: false, data: "first", error: undefined });
      expect(result.current.reload).toBe(reloadRef);

      // 3. Reload in flight: loading true, previous data retained
      act(() => result.current.reload());
      expect(result.current).toMatchObject({ loading: true, data: "first", error: undefined });
      expect(result.current.reload).toBe(reloadRef);

      // 4. Failing reload: loading false, error set, previous data still retained
      await settle(() => requests[1]!.reject(new Error("temporary outage")));
      expect(result.current).toMatchObject({ loading: false, data: "first", error: "temporary outage" });
      expect(result.current.reload).toBe(reloadRef);

      // 5. Next reload succeeds: loading false, error cleared, new data shown
      act(() => result.current.reload());
      expect(result.current).toMatchObject({ loading: true, data: "first", error: "temporary outage" });
      await settle(() => requests[2]!.resolve("second"));
      expect(result.current).toMatchObject({ loading: false, data: "second", error: undefined });
      expect(result.current.reload).toBe(reloadRef);
    });
  });

  describe("when the component unmounts before the request settles", () => {
    // React 19 no longer warns about an update to an unmounted component, so the test can only show
    // what is observable: nothing is logged and the last render is left as it was.
    it("takes the answer without an error or a warning", async () => {
      const spy = vi.spyOn(console, "error").mockImplementation(() => {});
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const { load, requests } = loader();
      const { result, unmount } = mount(load);
      unmount();

      await settle(() => requests[0]!.resolve("too late"));
      expect(result.current).toMatchObject({ data: undefined, error: undefined, loading: true });
      expect(spy).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    });

    it("takes the failure without an error or a warning", async () => {
      const spy = vi.spyOn(console, "error").mockImplementation(() => {});
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const { load, requests } = loader();
      const { result, unmount } = mount(load);
      unmount();

      // A rejection nothing handled would fail the whole Vitest run, so this also shows the hook handles it.
      await settle(() => requests[0]!.reject(new Error("too late")));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(result.current).toMatchObject({ data: undefined, error: undefined, loading: true });
      expect(spy).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    });
  });
});
