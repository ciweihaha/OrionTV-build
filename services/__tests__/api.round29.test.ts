// 第 29 轮 API 清洗回归：
// - searchVideos 同 source+id 重复条目原样透传，搜索页 FlatList
//   keyExtractor 用 `${source}:${id}`，重复即撞 key、串卡；
//   id 为 null/""/true 时 Number() 变成 0/0/1 也被当有效 id 放行。
// - getAggCategory 空 vod_id/空 vod_name 条目透传：首页 key 是
//   `agg:${vod_id}`，多个空 id 撞 key；同 vod_id 不同片名同样撞 key。
import { API } from "../api";

jest.mock("@react-native-async-storage/async-storage", () => ({
  setItem: jest.fn(async () => undefined),
  getItem: jest.fn(async () => null),
}));

function makeResponse(body: any) {
  return {
    status: 200,
    ok: true,
    headers: { get: () => null },
    body: undefined,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

describe("API 第 29 轮：重复/空身份条目清洗", () => {
  let fetchMock: jest.Mock;
  let api: API;

  beforeEach(() => {
    fetchMock = jest.fn();
    (global as any).fetch = fetchMock;
    api = new API("https://example.test");
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it("searchVideos：同 source+id 只留第一条，同 id 不同源/同源不同 id 保留", async () => {
    fetchMock.mockResolvedValue(
      makeResponse({
        results: [
          { id: 1, title: "庆余年", source: "s1", episodes: ["e1"] },
          { id: 1, title: "庆余年", source: "s1", episodes: ["e1-dup"] },
          { id: 1, title: "庆余年", source: "s2", episodes: ["e2"] },
          { id: 2, title: "庆余年第二季", source: "s1", episodes: ["e3"] },
        ],
      }),
    );
    const res = await api.searchVideos("庆余年");
    expect(res.results.map((r) => `${r.source}:${r.id}`)).toEqual(["s1:1", "s2:1", "s1:2"]);
    expect(res.results[0].episodes).toEqual(["e1"]);
  });

  it("searchVideos：id 为 null/空串/布尔不算有效 id，丢弃", async () => {
    fetchMock.mockResolvedValue(
      makeResponse({
        results: [
          { id: null, title: "甲", source: "s1" },
          { id: "", title: "乙", source: "s1" },
          { id: true, title: "丙", source: "s1" },
          { id: "  ", title: "丁", source: "s1" },
          { id: "5", title: "戊", source: "s1" },
        ],
      }),
    );
    const res = await api.searchVideos("x");
    expect(res.results.map((r) => r.title)).toEqual(["戊"]);
    expect(res.results[0].id).toBe(5);
  });

  it("getAggCategory：空 vod_id/空 vod_name 丢弃，同 vod_id 只留第一条", async () => {
    fetchMock.mockResolvedValue(
      makeResponse({
        code: 1,
        page: 1,
        pagecount: 1,
        limit: 20,
        total: 5,
        list: [
          { vod_id: "", vod_name: "无 id 片", vod_pic: "" },
          { vod_id: "x1", vod_name: "  ", vod_pic: "" },
          { vod_id: "a1", vod_name: "影片A", vod_pic: "" },
          { vod_id: "a1", vod_name: "影片A别名", vod_pic: "" },
          { vod_id: "b1", vod_name: "影片B", vod_pic: "" },
        ],
      }),
    );
    const res = await api.getAggCategory(1, 1);
    expect(res.list.map((it) => `${it.vod_id}:${it.vod_name}`)).toEqual([
      "a1:影片A",
      "b1:影片B",
    ]);
  });
});
