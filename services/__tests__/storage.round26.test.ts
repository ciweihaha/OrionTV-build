// 第 26 轮回归测试：已存设置读出时地址首尾空白清洗。
//
// 旧版本把带首尾空格/换行的 m3uUrl、apiBaseUrl 原样落盘；只修保存
// 路径的话，存量机器升级后读出的仍是带空格的地址，直播继续失败、
// 服务器请求继续拼错。读侧与写侧同口径：trim 后再用。
import { SettingsManager } from "../storage";

const mockStore = new Map<string, string>();
jest.mock("@react-native-async-storage/async-storage", () => ({
  getItem: jest.fn(async (key: string) => mockStore.get(key) ?? null),
  setItem: jest.fn(async (key: string, value: string) => {
    mockStore.set(key, value);
  }),
  removeItem: jest.fn(async (key: string) => {
    mockStore.delete(key);
  }),
  getAllKeys: jest.fn(async () => [...mockStore.keys()]),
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

describe("第26轮 SettingsManager.get 地址清洗", () => {
  beforeEach(() => {
    mockStore.clear();
    jest.clearAllMocks();
  });

  it("存量 m3uUrl / apiBaseUrl 带首尾空白时读出为清洗后地址", async () => {
    mockStore.set(
      "mytv_settings",
      JSON.stringify({
        apiBaseUrl: "  https://example.com  ",
        m3uUrl: "\nhttps://example.com/live.m3u ",
      }),
    );
    const settings = await SettingsManager.get();
    expect(settings.apiBaseUrl).toBe("https://example.com");
    expect(settings.m3uUrl).toBe("https://example.com/live.m3u");
  });
});
