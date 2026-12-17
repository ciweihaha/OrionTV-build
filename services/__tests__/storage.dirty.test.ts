import {
  FavoriteManager,
  LiveChannelPrefsManager,
  LoginCredentialsManager,
  PlayRecordManager,
  PlayerSettingsManager,
  SearchHistoryManager,
  SettingsManager,
} from "../storage";
import { storageConfig } from "../storageConfig";
import { api } from "../api";

const mockStore = new Map<string, string>();
const mockSecure = new Map<string, string>();
jest.mock("@react-native-async-storage/async-storage", () => ({
  getItem: jest.fn(async (key: string) => mockStore.get(key) ?? null),
  setItem: jest.fn(async (key: string, value: string) => { mockStore.set(key, value); }),
  removeItem: jest.fn(async (key: string) => { mockStore.delete(key); }),
}));

jest.mock("expo-secure-store", () => ({
  getItemAsync: jest.fn(async (key: string) => mockSecure.get(key) ?? null),
  setItemAsync: jest.fn(async (key: string, value: string) => { mockSecure.set(key, value); }),
  deleteItemAsync: jest.fn(async (key: string) => { mockSecure.delete(key); }),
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

describe("存储读出脏数据校验（第 6 轮）", () => {
  beforeEach(() => {
    mockStore.clear();
    mockSecure.clear();
    jest.clearAllMocks();
    storageConfig.setStorageType("localstorage");
  });
  afterEach(() => storageConfig.setStorageType(undefined));

  it.each(["null", "[]", '"x"', "123"])("播放设置存成 %s 时按空表，save 能写进去", async (raw) => {
    mockStore.set("mytv_player_settings", raw);
    await expect(PlayerSettingsManager.getAll()).resolves.toEqual({});
    await PlayerSettingsManager.save("s", "1", { playbackRate: 1.5 });
    await expect(PlayerSettingsManager.get("s", "1")).resolves.toEqual({ playbackRate: 1.5 });
  });

  it("收藏/播放记录剔除非对象条目，服务端非对象返回按空表", async () => {
    mockStore.set("mytv_favorites", JSON.stringify({ "a+1": { title: "A" }, "b+2": "x", "c+3": null }));
    await expect(FavoriteManager.getAll()).resolves.toEqual({ "a+1": { title: "A" } });
    mockStore.set("mytv_play_records", "null");
    await expect(PlayRecordManager.getAll()).resolves.toEqual({});

    storageConfig.setStorageType("database");
    (api.getFavorites as jest.Mock).mockResolvedValue(["x"]);
    await expect(FavoriteManager.getAll()).resolves.toEqual({});
    (api.getPlayRecords as jest.Mock).mockResolvedValue("x");
    await expect(PlayRecordManager.getAll()).resolves.toEqual({});
    (api.getSearchHistory as jest.Mock).mockResolvedValue({ a: 1 });
    await expect(SearchHistoryManager.get()).resolves.toEqual([]);
  });

  it("播放记录读出封顶 200 并保留 save_time 最新", async () => {
    const records: Record<string, unknown> = {};
    for (let i = 0; i < 250; i++) records[`s+${i}`] = { title: `t${i}`, save_time: i };
    mockStore.set("mytv_play_records", JSON.stringify(records));
    const all = await PlayRecordManager.getAll();
    expect(Object.keys(all)).toHaveLength(200);
    expect(all["s+249"]).toBeDefined();
    expect(all["s+0"]).toBeUndefined();
  });

  it("搜索历史过滤非字符串/重复并封顶 20，add 不崩", async () => {
    mockStore.set("mytv_search_history", JSON.stringify(["a", 1, "a", "", ...Array.from({ length: 30 }, (_, i) => `k${i}`)]));
    const history = await SearchHistoryManager.get();
    expect(history).toHaveLength(20);
    expect(history[0]).toBe("a");
    mockStore.set("mytv_search_history", '"x"');
    await SearchHistoryManager.add("新词");
    await expect(SearchHistoryManager.get()).resolves.toEqual(["新词"]);
  });

  it("设置字段类型脏时回落默认、其余合法字段保留", async () => {
    mockStore.set("mytv_settings", JSON.stringify({
      m3uUrl: 123,
      apiBaseUrl: null,
      autoSkipIntro: "false",
      introSkipSeconds: -5,
      incognitoMode: true,
      videoSource: { enabledAll: "yes", sources: { a: true, b: "false" } },
    }));
    const settings = await SettingsManager.get();
    expect(settings.m3uUrl).toContain("live.m3u");
    expect(settings.apiBaseUrl).toBeTruthy();
    expect(settings.autoSkipIntro).toBe(true);
    expect(settings.introSkipSeconds).toBe(90);
    expect(settings.incognitoMode).toBe(true);
    expect(settings.videoSource.enabledAll).toBe(true);
    expect(settings.videoSource.sources).toEqual({ a: true });
  });

  it("上次频道/凭据脏数据按无记录", async () => {
    mockStore.set("mytv_live_last_channel", JSON.stringify({ url: 123, name: "x" }));
    await expect(LiveChannelPrefsManager.getLastChannel()).resolves.toBeNull();
    mockStore.set("mytv_live_last_channel", JSON.stringify({ url: "https://x/live.m3u" }));
    await expect(LiveChannelPrefsManager.getLastChannel()).resolves.toEqual({ url: "https://x/live.m3u", name: "" });
    mockSecure.set("mytv_login_credentials", JSON.stringify({ username: "u" }));
    await expect(LoginCredentialsManager.get()).resolves.toBeNull();
  });
});
