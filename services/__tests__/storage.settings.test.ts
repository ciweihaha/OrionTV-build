// 内置默认直播源（services/storage.ts 的 DEFAULT_M3U_URL）：
// 新装或老版本存的空白 m3uUrl 都应回落到默认地址，打开直播直接可用；
// 用户填过的非空地址不受影响。
import { SettingsManager, LiveChannelPrefsManager, DEFAULT_M3U_URL, DEFAULT_VOD_CONFIG_URL } from "../storage";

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
    withTag: () => ({
      debug: jest.fn(),
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    }),
  };
  return { __esModule: true, default: loggerStub, Logger: loggerStub };
});

jest.mock("../api", () => ({
  api: {
    getPlayRecords: jest.fn(),
    savePlayRecord: jest.fn(),
    deletePlayRecord: jest.fn(),
    getFavorites: jest.fn(),
  },
}));

const SETTINGS_KEY = "mytv_settings";

describe("内置默认直播源 DEFAULT_M3U_URL", () => {
  beforeEach(() => {
    mockStore.clear();
    jest.clearAllMocks();
  });

  it("默认地址就是用户给的直播 M3U", () => {
    expect(DEFAULT_M3U_URL).toBe("https://live.ciweihaha.dpdns.org/live.m3u");
  });

  it("新装（无已存设置）时 m3uUrl 就是默认地址", async () => {
    const settings = await SettingsManager.get();
    expect(settings.m3uUrl).toBe(DEFAULT_M3U_URL);
  });

  it("老版本存的空白 m3uUrl 回落到默认地址", async () => {
    mockStore.set(SETTINGS_KEY, JSON.stringify({ apiBaseUrl: "", m3uUrl: "" }));
    const settings = await SettingsManager.get();
    expect(settings.m3uUrl).toBe(DEFAULT_M3U_URL);
  });

  it("用户填过的非空地址不受影响", async () => {
    const custom = "https://example.com/custom.m3u";
    mockStore.set(SETTINGS_KEY, JSON.stringify({ apiBaseUrl: "", m3uUrl: custom }));
    const settings = await SettingsManager.get();
    expect(settings.m3uUrl).toBe(custom);
  });

  it("保存后再读：默认地址能正常落盘", async () => {
    const settings = await SettingsManager.get();
    await SettingsManager.save({ m3uUrl: settings.m3uUrl });
    const reloaded = await SettingsManager.get();
    expect(reloaded.m3uUrl).toBe(DEFAULT_M3U_URL);
  });
});

// 内置默认点播配置（services/storage.ts 的 DEFAULT_VOD_CONFIG_URL，v1.7.11）：
// 与上面 DEFAULT_M3U_URL 同款逻辑——新装或老版本存的空白 apiBaseUrl 都
// 回落到 vod.json，API 地址栏默认就填好；用户填过的 MoonTV 地址不受影响。
describe("内置默认点播配置 DEFAULT_VOD_CONFIG_URL", () => {
  beforeEach(() => {
    mockStore.clear();
    jest.clearAllMocks();
  });

  it("默认点播配置就是用户核对过的 vod.json", () => {
    expect(DEFAULT_VOD_CONFIG_URL).toBe("https://okys-agg.208526382.workers.dev/vod.json");
  });

  it("新装（无已存设置）时 apiBaseUrl 就是默认点播配置", async () => {
    const settings = await SettingsManager.get();
    expect(settings.apiBaseUrl).toBe(DEFAULT_VOD_CONFIG_URL);
  });

  it("老版本存的空白 apiBaseUrl 回落到默认点播配置", async () => {
    mockStore.set(SETTINGS_KEY, JSON.stringify({ apiBaseUrl: "", m3uUrl: "" }));
    const settings = await SettingsManager.get();
    expect(settings.apiBaseUrl).toBe(DEFAULT_VOD_CONFIG_URL);
  });

  it("用户填过的 MoonTV 地址不受影响", async () => {
    const custom = "https://movie.ciweihaha.dpdns.org";
    mockStore.set(SETTINGS_KEY, JSON.stringify({ apiBaseUrl: custom, m3uUrl: "" }));
    const settings = await SettingsManager.get();
    expect(settings.apiBaseUrl).toBe(custom);
  });
});

// 旧域名迁移（2026-12-16）：ciweihaha.win 已放弃，老版本存进设置的
// 非空旧域名地址读出时改写到 ciweihaha.dpdns.org；第三方地址不碰。
describe("旧域名存量设置迁移", () => {
  beforeEach(() => {
    mockStore.clear();
    jest.clearAllMocks();
  });

  it("存的旧默认直播/点播地址读出时改到新域名", async () => {
    mockStore.set(
      SETTINGS_KEY,
      JSON.stringify({
        apiBaseUrl: "https://live.ciweihaha.win/vod.json",
        m3uUrl: "https://live.ciweihaha.win/live.m3u",
      }),
    );
    const settings = await SettingsManager.get();
    expect(settings.m3uUrl).toBe("https://live.ciweihaha.dpdns.org/live.m3u");
    expect(settings.apiBaseUrl).toBe(DEFAULT_VOD_CONFIG_URL);
  });

  it("存的断开 vod 子域名与旧默认点播读出时改到 workers.dev 主配置", async () => {
    for (const dead of [
      "https://vod.ciweihaha.dpdns.org/vod.json",
      "https://vod.ciweihaha.win/agg",
      "https://live.ciweihaha.dpdns.org/vod.json",
    ]) {
      mockStore.set(SETTINGS_KEY, JSON.stringify({ apiBaseUrl: dead, m3uUrl: "" }));
      const settings = await SettingsManager.get();
      expect(settings.apiBaseUrl).toBe(DEFAULT_VOD_CONFIG_URL);
    }
  });

  it("存的旧 MoonTV 地址改到新域名，第三方地址不动", async () => {
    mockStore.set(
      SETTINGS_KEY,
      JSON.stringify({
        apiBaseUrl: "https://movie.ciweihaha.win",
        m3uUrl: "https://example.com/custom.m3u",
      }),
    );
    const settings = await SettingsManager.get();
    expect(settings.apiBaseUrl).toBe("https://movie.ciweihaha.dpdns.org/");
    expect(settings.m3uUrl).toBe("https://example.com/custom.m3u");
  });
});

describe("直播收藏读出校验（三轮闭环 R3）", () => {
  const FAV_KEY = "mytv_live_fav_channels";
  beforeEach(() => {
    mockStore.clear();
    jest.clearAllMocks();
  });

  it("非数组脏数据按无收藏，不把对象漏给调用方", async () => {
    mockStore.set(FAV_KEY, JSON.stringify({ url: "https://a/1.m3u8" }));
    await expect(LiveChannelPrefsManager.getFavChannels()).resolves.toEqual([]);
  });

  it("过滤无 url 条目并截到写侧上限 100", async () => {
    const many = [
      { name: "无地址" },
      null,
      ...Array.from({ length: 105 }, (_, i) => ({
        url: `https://a/${i}.m3u8`,
        name: `台${i}`,
      })),
    ];
    mockStore.set(FAV_KEY, JSON.stringify(many));
    const favs = await LiveChannelPrefsManager.getFavChannels();
    expect(favs).toHaveLength(100);
    expect(favs[0].url).toBe("https://a/0.m3u8");
  });
});
