// 第 16 轮回归：清晰度探测去重只按源名，换一部片（同源）时旧探测
// 还没结束，新片的探测被误挡，清晰度角标永远不出现。
import useDetailStore from "../detailStore";
import { getResolutionFromM3U8 } from "@/services/m3u8";

jest.mock("@/services/api", () => ({
  api: { searchVideo: jest.fn(), searchVideos: jest.fn(), getResources: jest.fn() },
  isCancelError: () => false,
}));
jest.mock("@/services/m3u8", () => ({ getResolutionFromM3U8: jest.fn() }));
jest.mock("@/stores/settingsStore", () => ({
  useSettingsStore: { getState: () => ({ videoSource: { enabledAll: true, sources: {} } }) },
}));
jest.mock("@/services/storage", () => ({
  FavoriteManager: { isFavorited: jest.fn(async () => false) },
}));
jest.mock("react-native-toast-message", () => ({
  __esModule: true,
  default: { show: jest.fn() },
}), { virtual: true });
jest.mock("@/utils/Logger", () => {
  const stub = { withTag: () => ({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() }) };
  return { __esModule: true, default: stub, Logger: stub };
});

const mockProbe = getResolutionFromM3U8 as jest.Mock;

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

function setVideo(episode: string) {
  const item = {
    id: 1, title: "片", poster: "", episodes: [episode],
    source: "源A", source_name: "源A", year: "2024",
  };
  useDetailStore.setState({
    searchResults: [item],
    sources: [{ source: "源A", source_name: "源A", resolution: undefined }],
    detail: item,
    controller: new AbortController(),
  });
}

describe("detailStore 清晰度探测竞态", () => {
  beforeEach(() => jest.clearAllMocks());

  it("换片同源：旧探测未结束时新片仍能测，旧结果不覆盖", async () => {
    const oldProbe = deferred<string>();
    const newProbe = deferred<string>();
    mockProbe
      .mockImplementationOnce(() => oldProbe.promise)
      .mockImplementationOnce(() => newProbe.promise);

    setVideo("https://example.com/a.m3u8");
    const p1 = useDetailStore.getState().probeResolutionForSource("源A");

    // 换到另一部片，源名相同、剧集地址不同
    setVideo("https://example.com/b.m3u8");
    const p2 = useDetailStore.getState().probeResolutionForSource("源A");

    expect(mockProbe).toHaveBeenCalledTimes(2);
    newProbe.resolve("1080p");
    await p2;
    expect(useDetailStore.getState().searchResults[0].resolution).toBe("1080p");

    oldProbe.resolve("480p");
    await p1;
    expect(useDetailStore.getState().searchResults[0].resolution).toBe("1080p");
  });

  it("同一片同一源重复点选仍只测一次", async () => {
    const probe = deferred<string>();
    mockProbe.mockImplementation(() => probe.promise);
    setVideo("https://example.com/a.m3u8");
    const p1 = useDetailStore.getState().probeResolutionForSource("源A");
    const p2 = useDetailStore.getState().probeResolutionForSource("源A");
    expect(mockProbe).toHaveBeenCalledTimes(1);
    probe.resolve("720p");
    await Promise.all([p1, p2]);
    expect(useDetailStore.getState().searchResults[0].resolution).toBe("720p");
  });
});
