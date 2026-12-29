import { API, normalizeAggFilterGroups } from "../api";

jest.mock("@react-native-async-storage/async-storage", () => ({
  setItem: jest.fn(async () => undefined),
  getItem: jest.fn(async () => null),
}));

const BASE = "https://example.test";

function makeResponse(body: any) {
  return {
    status: 200,
    ok: true,
    headers: { get: () => null },
    body: undefined,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

describe("API 列表脏数据清洗（第 11 轮）", () => {
  let fetchMock: jest.Mock;
  let api: API;

  beforeEach(() => {
    fetchMock = jest.fn();
    (global as any).fetch = fetchMock;
    api = new API(BASE);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it("searchVideos：null/缺标题/缺 id 条目丢弃，字段类型归一化，episodes 只留非空字符串", async () => {
    fetchMock.mockResolvedValue(
      makeResponse({
        results: [
          null,
          "oops",
          { id: 1 },
          { title: "无 id" },
          {
            id: "2",
            title: "庆余年",
            poster: 123,
            source: "s1",
            source_name: null,
            year: 2024,
            episodes: ["https://a/1.m3u8", null, "", 42, "https://a/2.m3u8"],
          },
        ],
      }),
    );
    const res = await api.searchVideos("庆余年");
    expect(res.results).toEqual([
      expect.objectContaining({
        id: 2,
        title: "庆余年",
        poster: "123",
        source: "s1",
        source_name: "",
        year: "2024",
        episodes: ["https://a/1.m3u8", "https://a/2.m3u8"],
      }),
    ]);
    // 搜索页直接 item.id.toString()，id 必须是有限数字
    expect(() => res.results[0].id.toString()).not.toThrow();
  });

  it("searchVideo：结果含 null 条目不抛 TypeError，只留标题匹配的干净条目", async () => {
    fetchMock.mockResolvedValue(
      makeResponse({
        results: [null, { id: 3, title: "蜘蛛侠", source: "s1", episodes: "bad" }],
      }),
    );
    const res = await api.searchVideo("蜘蛛侠", "s1");
    expect(res.results).toHaveLength(1);
    expect(res.results[0].episodes).toEqual([]);
  });

  it("getResources：非数组返回空数组，脏条目丢弃、同 key 去重", async () => {
    fetchMock.mockResolvedValue(makeResponse({ oops: true }));
    await expect(api.getResources()).resolves.toEqual([]);

    fetchMock.mockResolvedValue(
      makeResponse([
        null,
        { name: "无 key" },
        { key: "a", api: "u1", name: "源A" },
        { key: "a", api: "u2", name: "源A重复" },
        { key: "b", api: 123, name: null },
      ]),
    );
    const res = await api.getResources();
    expect(res).toEqual([
      expect.objectContaining({ key: "a", api: "u1", name: "源A" }),
      expect.objectContaining({ key: "b", api: "123", name: "" }),
    ]);
  });

  it("getAggCategory：list 含 null/非对象不透传，字段归一化为字符串", async () => {
    fetchMock.mockResolvedValue(
      makeResponse({
        code: 1,
        page: 1,
        pagecount: 1,
        limit: 20,
        total: 3,
        list: [null, "oops", { vod_id: 9, vod_name: "片名", vod_pic: null, vod_year: 2024 }],
      }),
    );
    const res = await api.getAggCategory(1, 1);
    expect(res.list).toEqual([
      expect.objectContaining({ vod_id: "9", vod_name: "片名", vod_pic: "", vod_year: "2024" }),
    ]);
  });

  it("getDoubanData：list 含 null/非对象不透传，字段归一化为字符串", async () => {
    fetchMock.mockResolvedValue(
      makeResponse({
        code: 200,
        message: "ok",
        list: [null, 42, { title: "热门片", poster: null, rate: 8.5 }],
      }),
    );
    const res = await api.getDoubanData("movie", "热门");
    expect(res.list).toEqual([{ title: "热门片", poster: "", rate: "8.5" }]);
  });

  it("searchVideos：超大结果集封顶，防渲染/内存被服务端脏数据打爆", async () => {
    const many = Array.from({ length: 1500 }, (_, i) => ({
      id: i + 1,
      title: `片${i}`,
      source: `s${i}`,
      episodes: [],
    }));
    fetchMock.mockResolvedValue(makeResponse({ results: many }));
    const res = await api.searchVideos("片");
    expect(res.results.length).toBeLessThanOrEqual(1000);
  });

  it("normalizeAggFilterGroups：null 组/未知 key/value 非数组剔除，不抛 TypeError", () => {
    const groups = normalizeAggFilterGroups(
      [
        null,
        "oops",
        { key: "bogus", name: "未知", value: [{ n: "全部", v: "" }] },
        { key: "area", name: "地区", value: "bad" },
        { key: "year", name: "年代", value: [null, { n: "全部", v: "" }, { n: 2024, v: 2024 }] },
      ],
      1,
    );
    expect(groups).toEqual([
      { key: "year", name: "年代", value: [{ n: "全部", v: "" }, { n: "2024", v: "2024" }] },
    ]);
  });

  it("normalizeAggFilterGroups：同 key 重复组只留第一组，同组同 v 只留第一个", () => {
    const groups = normalizeAggFilterGroups(
      {
        "1": [
          { key: "area", name: "地区", value: [{ n: "全部", v: "" }, { n: "香港", v: "香港" }, { n: "港区", v: "香港" }] },
          { key: "area", name: "地区2", value: [{ n: "台湾", v: "台湾" }] },
        ],
      },
      1,
    );
    expect(groups).toEqual([
      { key: "area", name: "地区", value: [{ n: "全部", v: "" }, { n: "香港", v: "香港" }] },
    ]);
  });

  it("normalizeAggFilterGroups：单组选项封顶 200，防面板渲染被脏数据打爆", () => {
    const many = Array.from({ length: 500 }, (_, i) => ({ n: `选项${i}`, v: `v${i}` }));
    const groups = normalizeAggFilterGroups([{ key: "lang", name: "语言", value: many }], 1);
    expect(groups[0].value).toHaveLength(200);
  });
});
