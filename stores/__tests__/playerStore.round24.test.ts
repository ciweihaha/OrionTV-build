// 第 24 轮 playerStore 回归测试：片头/片尾标记的本集有效性与节流定时器。
//
// 1. 断点续播位置已在片头之后时，introSkipped 从未置位：用户手动拉回
//    片头想重看，播放中跳过逻辑会立刻把他再跳到片头结束处，片头永远
//    看不了（状态注释本意是“手动拉回片头后不再重复跳”）。
// 2. 片尾标记（剩余毫秒）超过本集片长时，自动切集不会触发（已有守卫），
//    但下一集预告的显示条件只看 outroStartTime 是否存在，预告也被误
//    抑制，用户失去点掉预告/提前切集的入口。
// 3. 播放记录节流定时器 reset 时不清：旧定时器会在新视频播放中途触发，
//    把新视频的节流标志提前清掉（多写一次记录，且节流口径被打乱）。
import usePlayerStore, { type PlaybackStatus } from "../playerStore";

const mockDetailState = {
  detail: {
    source: "s1",
    source_name: "s1",
    title: "T",
    id: 1,
    poster: "",
    year: "",
  },
  searchResults: [],
  error: null,
  init: jest.fn(async () => undefined),
  setDetail: jest.fn(async () => undefined),
};

jest.mock("@/services/storage", () => ({
  PlayRecordManager: {
    get: jest.fn(async () => null),
    getAll: jest.fn(async () => ({})),
    save: jest.fn(async () => undefined),
  },
  PlayerSettingsManager: {
    get: jest.fn(async () => null),
    save: jest.fn(async () => undefined),
  },
  parseRecordKey: (key: string) => {
    const sep = key.lastIndexOf("+");
    return sep >= 0
      ? { source: key.slice(0, sep), id: key.slice(sep + 1) }
      : { source: key, id: "" };
  },
}));

jest.mock("../detailStore", () => ({
  __esModule: true,
  default: { getState: () => mockDetailState },
  episodesSelectorBySource: () => () => ["u1", "u2"],
}));

jest.mock("@/stores/settingsStore", () => ({
  useSettingsStore: {
    getState: () => ({
      apiBaseUrl: "https://example.com",
      autoSkipIntro: true,
      introSkipSeconds: 90,
      nextEpisodeOverlayEnabled: true,
    }),
  },
}));

// 与 utils/introSkip 真实现同口径：手动标记优先，否则默认秒数兜底
jest.mock("@/utils/introSkip", () => ({
  resolveIntroEndTime: (markedMs: number | undefined, skipSeconds: number) => {
    if (markedMs !== undefined && markedMs > 0) return markedMs;
    if (skipSeconds > 0) return skipSeconds * 1000;
    return undefined;
  },
}));

jest.mock(
  "react-native-toast-message",
  () => ({
    __esModule: true,
    default: { show: jest.fn() },
  }),
  { virtual: true },
);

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

const DURATION = 2_700_000; // 45 分钟
const statusAt = (positionMillis: number): PlaybackStatus => ({
  isLoaded: true,
  isPlaying: true,
  isBuffering: false,
  positionMillis,
  durationMillis: DURATION,
  didJustFinish: false,
});

describe("playerStore 第 24 轮", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    usePlayerStore.setState({
      videoPlayer: { currentTime: 600, replay: jest.fn() } as never,
      currentEpisodeIndex: 0,
      episodes: [
        { url: "u1", title: "第 1 集" },
        { url: "u2", title: "第 2 集" },
      ],
      status: null,
      isLoading: false,
      introEndTime: undefined,
      outroStartTime: undefined,
      introSkipped: false,
      nextEpisodeDismissed: false,
      showNextEpisodeOverlay: false,
      _isRecordSaveThrottled: false,
      _seekTimeout: undefined,
    });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("断点在片头之后：置位 introSkipped，手动拉回片头不再被跳走", () => {
    const store = usePlayerStore.getState();
    // 断点续播到 10 分钟（片头结束点 90 秒）
    store.handlePlaybackStatusUpdate(statusAt(600_000));
    expect(usePlayerStore.getState().introSkipped).toBe(true);

    // 用户手动拉回开头重看片头：不能再自动跳到 90 秒
    store.handlePlaybackStatusUpdate(statusAt(0));
    expect(usePlayerStore.getState().videoPlayer?.currentTime).toBe(600);
  });

  it("从头播放仍自动跳过片头（无回归）", () => {
    usePlayerStore.getState().handlePlaybackStatusUpdate(statusAt(0));
    expect(usePlayerStore.getState().videoPlayer?.currentTime).toBe(90);
    expect(usePlayerStore.getState().introSkipped).toBe(true);
  });

  it("片尾标记超过本集片长：下一集预告照常显示", () => {
    // 标记是按剧保存的剩余毫秒，长集标的 50 分钟 > 本集 45 分钟片长
    usePlayerStore.setState({ outroStartTime: 3_000_000 });
    usePlayerStore
      .getState()
      .handlePlaybackStatusUpdate(statusAt(Math.floor(DURATION * 0.96)));
    expect(usePlayerStore.getState().showNextEpisodeOverlay).toBe(true);
    // 且没有误触发自动切集
    expect(usePlayerStore.getState().currentEpisodeIndex).toBe(0);
  });

  it("片尾标记在本集片长内：仍自动切下一集（无回归）", () => {
    usePlayerStore.setState({ outroStartTime: 60_000 });
    usePlayerStore
      .getState()
      .handlePlaybackStatusUpdate(statusAt(DURATION - 30_000));
    expect(usePlayerStore.getState().currentEpisodeIndex).toBe(1);
  });

  it("reset 清掉节流定时器：旧定时器不提前清新视频的节流标志", () => {
    const store = usePlayerStore.getState();
    usePlayerStore.setState({ status: statusAt(600_000) });
    store._savePlayRecord();
    expect(usePlayerStore.getState()._isRecordSaveThrottled).toBe(true);

    jest.advanceTimersByTime(6_000);
    store.reset();
    // 新视频打开，重新保存一次进入节流
    usePlayerStore.setState({
      status: statusAt(10_000),
      episodes: [{ url: "u1", title: "第 1 集" }],
      currentEpisodeIndex: 0,
    });
    usePlayerStore.getState()._savePlayRecord();
    expect(usePlayerStore.getState()._isRecordSaveThrottled).toBe(true);

    // 旧定时器本该在此时触发（t0+10s）：不能清掉新视频的节流
    jest.advanceTimersByTime(4_000);
    expect(usePlayerStore.getState()._isRecordSaveThrottled).toBe(true);

    // 新视频自己的 10 秒节流到期后正常清掉
    jest.advanceTimersByTime(6_000);
    expect(usePlayerStore.getState()._isRecordSaveThrottled).toBe(false);
  });
});
