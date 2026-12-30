// 第 26 轮回归测试：设置保存时地址首尾空白与多余尾斜杠。
//
// 远程输入/粘贴的地址常带首尾空格或换行。apiBaseUrl 保存时只 trim
// 且只剥一个尾斜杠（"https://host///" 存成 "https://host//"，拼
// /api/... 成三斜杠）；m3uUrl 更是原样落盘，带空格的直播地址
// fetch 直接失败，直播页报加载失败，用户看不出是空格的锅。
import { useSettingsStore } from "../settingsStore";
import { SettingsManager } from "@/services/storage";

jest.mock("@/services/storage", () => ({
  SettingsManager: {
    get: jest.fn(async () => ({ apiBaseUrl: "" })),
    save: jest.fn(async () => undefined),
  },
  LoginCredentialsManager: {
    clear: jest.fn(async () => undefined),
  },
  DEFAULT_M3U_URL: "https://live.ciweihaha.dpdns.org/live.m3u",
}));

jest.mock("@/services/api", () => ({
  api: {
    baseURL: "",
    setBaseUrl: jest.fn(),
    setVodConfigMode: jest.fn(),
    getServerConfig: jest.fn(async () => null),
  },
}));

jest.mock("@/services/storageConfig", () => ({
  storageConfig: { setStorageType: jest.fn() },
}));

jest.mock("@react-native-async-storage/async-storage", () => ({
  getItem: jest.fn(async () => null),
  setItem: jest.fn(async () => undefined),
  removeItem: jest.fn(async () => undefined),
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

const saveMock = SettingsManager.save as jest.Mock;

describe("第26轮 settingsStore.saveSettings 地址清洗", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    useSettingsStore.setState({ apiBaseUrl: "", m3uUrl: "", isModalVisible: true });
  });

  it("apiBaseUrl 首尾空白去掉、多余尾斜杠全剥；m3uUrl 首尾空白去掉", async () => {
    useSettingsStore.getState().setApiBaseUrl("  https://example.com///  ");
    useSettingsStore.getState().setM3uUrl("  https://example.com/live.m3u\n");
    await useSettingsStore.getState().saveSettings();

    expect(saveMock).toHaveBeenCalledWith(
      expect.objectContaining({
        apiBaseUrl: "https://example.com",
        m3uUrl: "https://example.com/live.m3u",
      }),
    );
    // 本会话内 store 里的值也要是清洗后的：直播页直接读它，
    // 不能等重启重读设置才变好
    expect(useSettingsStore.getState().apiBaseUrl).toBe("https://example.com");
    expect(useSettingsStore.getState().m3uUrl).toBe("https://example.com/live.m3u");
  });

  it("不带协议的地址补协议后同样不留尾斜杠", async () => {
    useSettingsStore.getState().setApiBaseUrl(" example.com// ");
    useSettingsStore.getState().setM3uUrl("https://example.com/live.m3u");
    await useSettingsStore.getState().saveSettings();

    expect(saveMock).toHaveBeenCalledWith(
      expect.objectContaining({ apiBaseUrl: "https://example.com" }),
    );
  });
});
