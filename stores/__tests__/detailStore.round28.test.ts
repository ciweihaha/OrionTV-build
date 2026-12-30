// 第 28 轮 detailStore 回归：init 换新视频时清了 searchResults/detail，
// 却没清 sources。sources 是上一部视频的源列表，PlayerControls 用它
// 按 detail.source 查源名显示；新视频加载中/加载失败时 sources 还留着
// 上一部的数据，源名可能串到新视频上（同 source 键时显示旧源名），
// 且与 searchResults 不一致。init 应一并清空。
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
    id: 1,
    title: "新片",
    poster: "",
    episodes: ["https://example.com/ep1.m3u8"],
    source: "源A",
    source_name: "源A",
    year: "2026",
    ...overrides,
  };
}

describe("detailStore 第 28 轮：init 清空上一部视频的 sources", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("init 开始（请求未回）时 sources 已清空，不留上一部视频的源", async () => {
    useDetailStore.setState({
      sources: [{ source: "源A", source_name: "上一部的源名", resolution: "1080p" }],
      searchResults: [result({ title: "上一部" })],
      detail: result({ title: "上一部" }),
    });

    let resolveSearch!: (v: { results: SearchResult[] }) => void;
    mockSearchVideo.mockImplementation(
      () => new Promise((resolve) => { resolveSearch = resolve; }),
    );
    mockSearchVideos.mockResolvedValue({ results: [] });

    const initPromise = useDetailStore.getState().init("新片", "源A", "1");

    // 旧代码：这里 sources 仍是上一部视频的那份。
    expect(useDetailStore.getState().sources).toEqual([]);
    expect(useDetailStore.getState().searchResults).toEqual([]);

    resolveSearch({ results: [result({})] });
    await initPromise;
    expect(useDetailStore.getState().sources).toEqual([
      { source: "源A", source_name: "源A", resolution: undefined },
    ]);
  });
});
