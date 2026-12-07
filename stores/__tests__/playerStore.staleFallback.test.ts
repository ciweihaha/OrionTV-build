// Regression: an older fallback request must not clear a newer video's loading state.
import usePlayerStore from "../playerStore";

const mockFallbackResult = {
  source: "fallback",
  source_name: "fallback",
  episodes: ["fallback-episode"],
};

let mockDetailState: any;

jest.mock("@/services/storage", () => ({
  PlayRecordManager: {
    get: jest.fn(async () => null),
    getAll: jest.fn(async () => ({})),
    save: jest.fn(async () => undefined),
  },
  PlayerSettingsManager: { get: jest.fn(async () => null), save: jest.fn(async () => undefined) },
  parseRecordKey: (key: string) => ({ source: key, id: "" }),
}));

jest.mock("../detailStore", () => ({
  __esModule: true,
  default: { getState: () => mockDetailState },
  episodesSelectorBySource: () => () => [],
}));

jest.mock("@/stores/settingsStore", () => ({
  useSettingsStore: { getState: () => ({ apiBaseUrl: "https://example.com" }) },
}));
jest.mock("@/utils/introSkip", () => ({ resolveIntroEndTime: jest.fn(() => 0) }));
jest.mock("react-native-toast-message", () => ({
  __esModule: true,
  default: { show: jest.fn() },
}), { virtual: true });
jest.mock("@/utils/Logger", () => {
  const loggerStub = { withTag: () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }) };
  return { __esModule: true, default: loggerStub, Logger: loggerStub };
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe("playerStore stale fallback isolation", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockDetailState = {
      detail: { source: "old-source", source_name: "old", title: "Old", id: "old-id" },
      searchResults: [],
      error: null,
      init: jest.fn(),
      setDetail: jest.fn(),
      markSourceAsFailed: jest.fn(),
      getNextAvailableSource: jest.fn(() => mockFallbackResult),
    };
    usePlayerStore.setState({
      videoPlayer: null,
      episodes: [{ url: "https://old.example/episode.m3u8", title: "Episode 1" }],
      currentEpisodeIndex: 0,
      isLoading: false,
      status: null,
    });
  });

  it("旧备用源请求失败时不清除新视频的加载状态", async () => {
    const fallback = deferred<void>();
    const newDetailInit = deferred<void>();
    mockDetailState.setDetail.mockReturnValue(fallback.promise);
    mockDetailState.init.mockReturnValue(newDetailInit.promise);

    const oldError = usePlayerStore.getState().handleVideoError(
      "network",
      "https://old.example/episode.m3u8",
    );

    // 新视频开始加载，递增 loadVideoSeq；让其 detail init 保持 pending。
    const newLoad = usePlayerStore.getState().loadVideo({
      source: "new-source",
      id: "new-id",
      episodeIndex: 0,
      title: "New",
    });
    expect(usePlayerStore.getState().isLoading).toBe(true);

    // 旧 fallback 失败：不得把新视频的 isLoading 改成 false。
    fallback.reject(new Error("fallback request failed"));
    await oldError;
    expect(usePlayerStore.getState().isLoading).toBe(true);

    newDetailInit.resolve();
    await newLoad;
  });
});
