// 第 30 轮：直播磁盘缓存/收藏频道/搜索历史读侧与写侧、网络解析同口径
// （trim、去重、合并）。此前缓存路径保留同 url 重复台与同名多条、
// 收藏保留空 url 与迁移后重复条目、搜索历史 trim 前去重。
import { sanitizeCachedChannels, normalizeChannel } from "../m3u";
import { LiveChannelPrefsManager, SearchHistoryManager } from "../storage";
import { storageConfig } from "../storageConfig";

const mockStore = new Map<string, string>();
jest.mock("@react-native-async-storage/async-storage", () => ({
  getItem: jest.fn(async (key: string) => mockStore.get(key) ?? null),
  setItem: jest.fn(async (key: string, value: string) => { mockStore.set(key, value); }),
  removeItem: jest.fn(async (key: string) => { mockStore.delete(key); }),
}));

jest.mock("expo-secure-store", () => ({
  getItemAsync: jest.fn(),
  setItemAsync: jest.fn(),
  deleteItemAsync: jest.fn(),
}));

jest.mock("@/utils/Logger", () => {
  const loggerStub = {
    withTag: () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }),
  };
  return { __esModule: true, default: loggerStub, Logger: loggerStub };
});

jest.mock("../api", () => ({
  api: {
    getPlayRecords: jest.fn(),
    savePlayRecord: jest.fn(),
    deletePlayRecord: jest.fn(),
    getFavorites: jest.fn(),
    getSearchHistory: jest.fn(),
  },
}));

describe("sanitizeCachedChannels 与 parseM3U 同口径（第 30 轮）", () => {
  it("同 url 重复台只留第一条，纯空白 url 丢弃", () => {
    const channels = sanitizeCachedChannels([
      { url: "https://example.test/a.m3u8", name: "台A" },
      { url: " https://example.test/a.m3u8 ", name: "台A重复" },
      { url: "   ", name: "空白地址" },
      { url: "https://example.test/b.m3u8", name: "台B" },
    ]);
    expect(channels.map((c) => c.name)).toEqual(["台A", "台B"]);
  });

  it("同名频道合并多线路（台名带空白也合并），无名台不合并", () => {
    const channels = sanitizeCachedChannels([
      { url: "https://example.test/a.m3u8", name: " 台A " },
      { url: "https://example.test/a2.m3u8", name: "台A", tvgId: " a " },
      { url: "https://example.test/x.m3u8" },
      { url: "https://example.test/y.m3u8" },
    ]);
    expect(channels).toHaveLength(3);
    expect(channels[0].name).toBe("台A");
    expect(channels[0].urls).toEqual([
      "https://example.test/a.m3u8",
      "https://example.test/a2.m3u8",
    ]);
    expect(channels[0].tvgId).toBe("a");
  });

  it("id 恒等于 trim 后的 url，旧任意 id 不保留", () => {
    const ch = normalizeChannel({
      id: "old-id",
      url: " https://example.test/a.m3u8 ",
      name: " 台A ",
      group: " G ",
      urls: [" https://example.test/b.m3u8 ", "https://example.test/b.m3u8"],
    });
    expect(ch.id).toBe("https://example.test/a.m3u8");
    expect(ch.url).toBe("https://example.test/a.m3u8");
    expect(ch.name).toBe("台A");
    expect(ch.group).toBe("G");
    expect(ch.urls).toEqual([
      "https://example.test/a.m3u8",
      "https://example.test/b.m3u8",
    ]);
  });
});

describe("直播收藏/上次频道/搜索历史读侧清洗（第 30 轮）", () => {
  beforeEach(() => {
    mockStore.clear();
    jest.clearAllMocks();
    storageConfig.setStorageType("localstorage");
  });
  afterEach(() => storageConfig.setStorageType(undefined));

  it("收藏丢空 url、trim、迁移后去重、name 脏回落空串", async () => {
    mockStore.set(
      "mytv_live_fav_channels",
      JSON.stringify([
        { url: "", name: "空" },
        { url: "   ", name: "空白" },
        { url: " https://live.ciweihaha.win/a.m3u8 ", name: " 台A " },
        { url: "https://live.ciweihaha.dpdns.org/a.m3u8", name: "台A新域名重复" },
        { url: "https://example.test/b.m3u8", name: 123 },
      ]),
    );
    await expect(LiveChannelPrefsManager.getFavChannels()).resolves.toEqual([
      { url: "https://live.ciweihaha.dpdns.org/a.m3u8", name: "台A" },
      { url: "https://example.test/b.m3u8", name: "" },
    ]);
  });

  it("收藏封顶在去重之后，重复条目不挤掉真收藏", async () => {
    const many = [
      ...Array.from({ length: 60 }, () => ({ url: "https://a/dup.m3u8", name: "重复" })),
      ...Array.from({ length: 105 }, (_, i) => ({
        url: `https://a/${i}.m3u8`,
        name: `台${i}`,
      })),
    ];
    mockStore.set("mytv_live_fav_channels", JSON.stringify(many));
    const favs = await LiveChannelPrefsManager.getFavChannels();
    expect(favs).toHaveLength(100);
    expect(favs[1].url).toBe("https://a/0.m3u8");
  });

  it("上次频道纯空白 url 按无记录，带空白地址 trim 后迁移", async () => {
    mockStore.set(
      "mytv_live_last_channel",
      JSON.stringify({ url: "   ", name: "台A" }),
    );
    await expect(LiveChannelPrefsManager.getLastChannel()).resolves.toBeNull();
    mockStore.set(
      "mytv_live_last_channel",
      JSON.stringify({ url: " https://live.ciweihaha.win/a.m3u8 ", name: " 台A " }),
    );
    await expect(LiveChannelPrefsManager.getLastChannel()).resolves.toEqual({
      url: "https://live.ciweihaha.dpdns.org/a.m3u8",
      name: "台A",
    });
  });

  it("搜索历史 trim 后去重并保留 trim 后的词", async () => {
    mockStore.set(
      "mytv_search_history",
      JSON.stringify([" 庆余年 ", "庆余年", "  ", "繁花"]),
    );
    await expect(SearchHistoryManager.get()).resolves.toEqual(["庆余年", "繁花"]);
  });
});
