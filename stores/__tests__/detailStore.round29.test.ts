// 第 29 轮 detailStore 回归：首选源无结果走全量回落时，回落请求在飞
// 期间用户已打开另一部视频（新 init 成功），旧回落随后返回空结果，
// 分支里无 signal.aborted 守卫就 set error“未找到”，把新详情盖成报错屏。
// 同文件其它分支（回落成功/回落抛错/标准分支）都有守卫，唯独空结果漏了。
import useDetailStore from "../detailStore";
import { api, type SearchResult } from "@/services/api";

jest.mock("@/services/api", () => ({
  api: {
    searchVideo: jest.fn(),
    searchVideos: jest.fn(),
    getResources: jest.fn(),
  },
  isCancelError: (error: unknown) => {
    if (!error || typeof error !== "object") return false;
    const { name, message } = error as { name?: unknown; message?: unknown };
    if (name === "AbortError") return true;
    if (typeof message === "string" && /abort|cancel/i.test(message)) return true;
    return false;
  },
}));

jest.mock("@/services/m3u8", () => ({
  getResolutionFromM3U8: jest.fn(async () => undefined),
}));

jest.mock("@/stores/settingsStore", () => ({
  useSettingsStore: {
    getState: () => ({ videoSource: { enabledAll: true, sources: {} } }),
  },
}));

jest.mock("@/services/storage", () => ({
  FavoriteManager: { isFavorited: jest.fn(async () => false) },
}));

jest.mock("react-native-toast-message", () => ({
  __esModule: true,
  default: { show: jest.fn() },
}), { virtual: true });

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

const mockSearchVideo = api.searchVideo as jest.Mock;
const mockSearchVideos = api.searchVideos as jest.Mock;

function result(overrides: Partial<SearchResult>): SearchResult {
  return {
    id: 2,
    title: "新片",
    poster: "",
    episodes: ["https://example.com/ep1.m3u8"],
    source: "源B",
    source_name: "源B",
    year: "2026",
    ...overrides,
  };
}

describe("detailStore 第 29 轮：旧回落空结果不覆盖新详情", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("旧 init 回落迟到返回空，不写 error 盖掉已成功的新 init", async () => {
    // 旧 init：首选源无结果 -> 全量回落在飞（手动 resolve）
    mockSearchVideo.mockResolvedValueOnce({ results: [] });
    let resolveFallback!: (v: { results: SearchResult[] }) => void;
    mockSearchVideos.mockImplementationOnce(
      () => new Promise((resolve) => { resolveFallback = resolve; }),
    );
    const oldInit = useDetailStore.getState().init("旧片", "源A", "1");
    // 等旧 init 走到回落请求
    await Promise.resolve();
    await Promise.resolve();
    expect(mockSearchVideos).toHaveBeenCalledTimes(1);

    // 新 init：首选源成功，后台全量搜索也成功
    mockSearchVideo.mockResolvedValueOnce({ results: [result({})] });
    mockSearchVideos.mockResolvedValueOnce({ results: [result({})] });
    await useDetailStore.getState().init("新片", "源B", "2");
    expect(useDetailStore.getState().detail?.title).toBe("新片");
    expect(useDetailStore.getState().error).toBeNull();

    // 旧回落这时才返回空结果：旧代码无守卫 set error，盖掉新详情
    resolveFallback({ results: [] });
    await oldInit;

    expect(useDetailStore.getState().error).toBeNull();
    expect(useDetailStore.getState().detail?.title).toBe("新片");
    expect(useDetailStore.getState().loading).toBe(false);
  });
});
