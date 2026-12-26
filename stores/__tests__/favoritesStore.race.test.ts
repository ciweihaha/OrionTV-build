// 第 16 轮回归：收藏页每次聚焦都刷新，两次刷新并发时先发的慢请求
// 后到会覆盖后发的（取消收藏后快速进出页面，已取消的那条又回来）。
import useFavoritesStore from "../favoritesStore";
import { FavoriteManager } from "@/services/storage";

jest.mock("@/services/storage", () => ({
  FavoriteManager: { getAll: jest.fn() },
}));

const mockGetAll = FavoriteManager.getAll as jest.Mock;

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const fav = (title: string, save_time: number) => ({
  title, cover: "", poster: "", source_name: "源A", total_episodes: 1,
  search_title: title, year: "2024", save_time,
});

describe("favoritesStore 并发刷新竞态", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    useFavoritesStore.setState({ favorites: [], loading: false, error: null });
  });

  it("旧请求后到不覆盖新结果", async () => {
    const first = deferred<Record<string, unknown>>();
    const second = deferred<Record<string, unknown>>();
    mockGetAll
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);

    const p1 = useFavoritesStore.getState().fetchFavorites();
    const p2 = useFavoritesStore.getState().fetchFavorites();

    second.resolve({ "源A+2": fav("新收藏", 2) });
    await p2;
    expect(useFavoritesStore.getState().favorites.map((f) => f.title)).toEqual(["新收藏"]);

    first.resolve({ "源A+1": fav("已取消的旧收藏", 1) });
    await p1;
    expect(useFavoritesStore.getState().favorites.map((f) => f.title)).toEqual(["新收藏"]);
    expect(useFavoritesStore.getState().loading).toBe(false);
  });

  it("旧请求后到报错不盖掉新结果", async () => {
    const first = deferred<Record<string, unknown>>();
    const second = deferred<Record<string, unknown>>();
    mockGetAll
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);

    const p1 = useFavoritesStore.getState().fetchFavorites();
    const p2 = useFavoritesStore.getState().fetchFavorites();

    second.resolve({ "源A+2": fav("新收藏", 2) });
    await p2;
    first.reject(new Error("旧请求网络错误"));
    await p1;

    const state = useFavoritesStore.getState();
    expect(state.favorites.map((f) => f.title)).toEqual(["新收藏"]);
    expect(state.error).toBeNull();
    expect(state.loading).toBe(false);
  });
});
