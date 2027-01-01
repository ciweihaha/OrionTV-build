// 第 29 轮 homeStore 回归：CMS 翻页时屏上列表按片名去重，但写入缓存的
// mergedData 是 existing + newItems 原样拼接——agg 换页重叠（同片不同站）
// 时重复片名进缓存，切分类再回来命中缓存就出重复卡片、FlatList key 撞车。
// 缓存合并应与屏上同口径去重（豆瓣分支早已如此，CMS 分支漏了）。
import useHomeStore from "../homeStore";
import { api } from "@/services/api";

jest.mock("@/services/api", () => ({
  api: {
    baseURL: "https://example.com",
    getAggCategory: jest.fn(),
    getDoubanData: jest.fn(),
  },
  isCancelError: () => false,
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

function aggPage(items: { id: string; name: string }[], pagecount = 100) {
  return {
    code: 1,
    page: 1,
    pagecount,
    total: items.length,
    list: items.map((it) => ({
      vod_id: it.id,
      vod_name: it.name,
      vod_pic: "",
      vod_year: "2026",
      vod_area: "美国",
      vod_douban_score: "",
      type_name: "电影",
    })),
  };
}

describe("homeStore 第 29 轮：CMS 翻页缓存去重", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("翻页重叠同名片不进缓存，切走再回来命中缓存无重复卡片", async () => {
    const movie = useHomeStore.getState().categories.find((c) => c.title === "电影")!;
    useHomeStore.setState({
      selectedCategory: movie,
      contentData: [],
      loading: false,
      loadingMore: false,
      pageStart: 0,
      aggPage: 0,
      hasMore: true,
      error: null,
      errorDetail: null,
      aggFilters: { area: "", year: "", lang: "", order: "" },
    });
    getAggCategoryMock
      .mockResolvedValueOnce(aggPage([
        { id: "a1", name: "影片A" },
        { id: "b1", name: "影片B" },
      ]))
      // 第 2 页：影片B 由另一站重复返回（vod_id 不同）、影片C 同页出现两次
      .mockResolvedValueOnce(aggPage([
        { id: "b2", name: "影片B" },
        { id: "c1", name: "影片C" },
        { id: "c2", name: "影片C" },
      ]));

    await useHomeStore.getState().loadMoreData();
    await useHomeStore.getState().loadMoreData();
    expect(useHomeStore.getState().contentData.map((it) => it.title)).toEqual([
      "影片A", "影片B", "影片C",
    ]);

    // 切到豆瓣分类再切回来：命中 CMS 缓存，旧代码缓存里是 A,B,B,C,C
    getDoubanDataMock.mockResolvedValue({
      code: 200, message: "", list: [{ title: "热剧", poster: "", rate: "" }],
    });
    const hot = useHomeStore.getState().categories.find((c) => c.title === "热门剧集")!;
    useHomeStore.getState().selectCategory(hot);
    await Promise.resolve();
    useHomeStore.getState().selectCategory(movie);

    const titles = useHomeStore.getState().contentData.map((it) => it.title);
    expect(titles).toEqual(["影片A", "影片B", "影片C"]);
    expect(new Set(titles).size).toBe(titles.length);
  });
});
