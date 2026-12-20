// 第 10 轮：首页列表去重与分页偏移。
// - 首屏同一页内同名条目（agg 不同站同片 / 豆瓣重叠）原来不去重，
//   FlatList keyExtractor 用片名，重复片名撞 key、网格出重复卡片；
//   翻页追加却有去重，首屏漏了。
// - 豆瓣翻页偏移 pageStart 原来按去重后条数推进：整页都是重复时
//   偏移原地不动、hasMore 仍为 true，滚动会无限重发同一页请求。
//   偏移是服务端 offset，必须按原始返回条数推进。
import useHomeStore from "../homeStore";
import { api } from "@/services/api";

jest.mock("@/services/api", () => ({
  api: {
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
    getState: () => ({ apiBaseUrl: "https://example.com" }),
  },
}));

const getAggCategoryMock = api.getAggCategory as jest.Mock;
const getDoubanDataMock = api.getDoubanData as jest.Mock;

function doubanResponse(titles: string[]) {
  return {
    code: 200,
    message: "",
    list: titles.map((title) => ({ title, poster: "", rate: "" })),
  };
}

function aggResponse(names: string[]) {
  return {
    code: 1,
    page: 1,
    pagecount: 100,
    total: names.length,
    list: names.map((name, i) => ({
      vod_id: `id-${i}`,
      vod_name: name,
      vod_pic: "",
      vod_year: "2026",
      vod_area: "美国",
      vod_douban_score: "",
      type_name: "电影",
    })),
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

describe("homeStore 去重与分页偏移（第 10 轮）", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("豆瓣首屏同页重复片名去重，pageStart 按原始条数推进", async () => {
    resetStore("豆瓣 Top250");
    getDoubanDataMock.mockResolvedValueOnce(
      doubanResponse(["影片A", "影片B", "影片A", "影片C"]),
    );

    await useHomeStore.getState().loadMoreData();

    const state = useHomeStore.getState();
    expect(state.contentData.map((it) => it.title)).toEqual(["影片A", "影片B", "影片C"]);
    // 偏移是服务端 offset：原始返回 4 条，下次从 4 开始，不能按去重后 3 条
    expect(state.pageStart).toBe(4);
  });

  it("豆瓣翻页整页重复时偏移仍推进，不原地重发同一页", async () => {
    resetStore("豆瓣 Top250");
    getDoubanDataMock
      .mockResolvedValueOnce(doubanResponse(["影片A", "影片B"]))
      .mockResolvedValueOnce(doubanResponse(["影片A", "影片B"]))
      .mockResolvedValueOnce(doubanResponse(["影片C"]));

    await useHomeStore.getState().loadMoreData();
    expect(useHomeStore.getState().pageStart).toBe(2);

    // 第二页整页与已有重复：内容不变，但偏移必须推进到 4
    await useHomeStore.getState().loadMoreData();
    expect(useHomeStore.getState().contentData.map((it) => it.title)).toEqual(["影片A", "影片B"]);
    expect(useHomeStore.getState().pageStart).toBe(4);

    // 第三次请求应带新偏移 4，而不是重发偏移 2 的同一页
    await useHomeStore.getState().loadMoreData();
    expect(getDoubanDataMock).toHaveBeenLastCalledWith(
      "movie",
      "top250",
      20,
      4,
      expect.anything(),
    );
    expect(useHomeStore.getState().contentData.map((it) => it.title)).toEqual([
      "影片A",
      "影片B",
      "影片C",
    ]);
  });

  it("CMS 首屏同页重复片名去重", async () => {
    resetStore("动漫");
    getAggCategoryMock.mockResolvedValueOnce(
      aggResponse(["动漫A", "动漫B", "动漫A"]),
    );

    await useHomeStore.getState().loadMoreData();

    const state = useHomeStore.getState();
    expect(state.contentData.map((it) => it.title)).toEqual(["动漫A", "动漫B"]);
    expect(state.pageStart).toBe(3);
    expect(state.aggPage).toBe(1);
  });
});
