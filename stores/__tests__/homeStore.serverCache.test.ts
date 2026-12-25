// 第 15 轮：首页豆瓣缓存键带服务器地址。
// 豆瓣分类（热门剧集/豆瓣 Top250）走用户 MoonTV 服务器的 /api/douban，
// 原缓存键只有分类+tag：换服务器后 5 分钟内切回该分类，会命中旧服务器
// 的缓存直接显示，卡片点进详情又按新服务器搜，数据对不上（与第 14 轮
// 搜索缓存同类问题）。CMS 分类走固定 agg 地址，不受服务器切换影响。
// 另外加载途中换服务器，旧服务器的豆瓣结果不得再写上屏。
import useHomeStore from "../homeStore";
import { api } from "@/services/api";

jest.mock("@/services/api", () => ({
  api: {
    baseURL: "https://server-a.example.com",
    getAggCategory: jest.fn(),
    getDoubanData: jest.fn(),
  },
  isCancelError: (error: unknown) => {
    if (!error || typeof error !== "object") return false;
    const { name, message } = error as { name?: unknown; message?: unknown };
    if (name === "AbortError") return true;
    if (typeof message === "string" && /abort|cancel/i.test(message)) return true;
    return false;
  },
}));

jest.mock("@/services/storage", () => ({
  PlayRecordManager: { getAll: jest.fn(async () => ({})) },
  parseRecordKey: (key: string) => {
    const sep = key.lastIndexOf("+");
    return sep >= 0
      ? { source: key.slice(0, sep), id: key.slice(sep + 1) }
      : { source: key, id: "" };
  },
}));

jest.mock("../authStore", () => ({
  __esModule: true,
  default: {
    getState: () => ({
      isLoggedIn: false,
      checkLoginStatus: jest.fn(async () => undefined),
    }),
  },
}));

jest.mock("../settingsStore", () => ({
  useSettingsStore: {
    getState: () => ({ apiBaseUrl: "https://server-a.example.com" }),
  },
}));

const getDoubanDataMock = api.getDoubanData as jest.Mock;

function doubanResponse(titles: string[]) {
  return {
    code: 200,
    message: "",
    list: titles.map((title) => ({ title, poster: "", rate: "" })),
  };
}

function resetStore(categoryTitle: string) {
  const category = useHomeStore
    .getState()
    .categories.find((c) => c.title === categoryTitle)!;
  useHomeStore.setState({
    selectedCategory: category,
    contentData: [],
    loading: false,
    loadingMore: false,
    pageStart: 0,
    aggPage: 0,
    hasMore: true,
    error: null,
    errorDetail: null,
  });
  return category;
}

describe("homeStore 豆瓣缓存键带服务器地址（第 15 轮）", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    api.baseURL = "https://server-a.example.com";
  });

  it("换服务器后不命中旧服务器的豆瓣缓存，切回原服务器仍命中", async () => {
    resetStore("豆瓣 Top250");
    getDoubanDataMock.mockResolvedValueOnce(doubanResponse(["服务器A的片"]));
    await useHomeStore.getState().fetchInitialData();
    expect(useHomeStore.getState().contentData.map((it) => it.title)).toEqual([
      "服务器A的片",
    ]);
    expect(getDoubanDataMock).toHaveBeenCalledTimes(1);

    // 换到服务器 B：必须重新拉，不能把 A 的缓存当 B 的数据显示
    api.baseURL = "https://server-b.example.com";
    getDoubanDataMock.mockResolvedValueOnce(doubanResponse(["服务器B的片"]));
    await useHomeStore.getState().fetchInitialData();
    expect(getDoubanDataMock).toHaveBeenCalledTimes(2);
    expect(useHomeStore.getState().contentData.map((it) => it.title)).toEqual([
      "服务器B的片",
    ]);

    // 切回服务器 A：A 的缓存还在 5 分钟内，直接命中不重拉
    api.baseURL = "https://server-a.example.com";
    await useHomeStore.getState().fetchInitialData();
    expect(getDoubanDataMock).toHaveBeenCalledTimes(2);
    expect(useHomeStore.getState().contentData.map((it) => it.title)).toEqual([
      "服务器A的片",
    ]);
  });

  it("豆瓣加载途中换服务器，旧结果不写上屏", async () => {
    resetStore("热门剧集");
    let resolveLoad: (value: unknown) => void = () => undefined;
    getDoubanDataMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLoad = resolve;
        }),
    );

    const pending = useHomeStore.getState().loadMoreData();
    // 请求还在飞时用户换了服务器，旧服务器结果回来也不能上屏
    api.baseURL = "https://server-b.example.com";
    resolveLoad(doubanResponse(["旧服务器的片"]));
    await pending;

    expect(useHomeStore.getState().contentData).toEqual([]);
  });
});
