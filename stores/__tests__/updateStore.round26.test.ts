// 第 26 轮回归测试：更新检查的 lastCheckTime 脏值与并发竞态。
//
// 1) AsyncStorage 里 lastCheckTime 存坏（非数字）时 parseInt 得 NaN，
//    _layout 的 Date.now() - NaN > 间隔恒为 false，自动检查更新
//    永远不再触发；存成未来时间（时钟回拨/数据损坏）同理，要等到
//    那个未来时刻 +12 小时才恢复。
// 2) 冷启动静默检查与用户手动检查并发时，先发的慢请求后到会覆盖
//    后发的结果：新版提示被旧结果清掉，或旧请求的失败把已发现的
//    更新打回 updateAvailable=false。
import { useUpdateStore, initUpdateStore } from "../updateStore";
import AsyncStorage from "@react-native-async-storage/async-storage";
import updateService from "../../services/updateService";

jest.mock("../../services/updateService", () => ({
  __esModule: true,
  default: {
    getCurrentVersion: jest.fn(() => "1.7.40"),
    checkVersion: jest.fn(),
    isUpdateAvailable: jest.fn((v: string) => v > "1.7.40"),
    downloadApk: jest.fn(),
    installApk: jest.fn(),
  },
}));

const mockStore = new Map<string, string>();
jest.mock("@react-native-async-storage/async-storage", () => ({
  getItem: jest.fn(async (key: string) => mockStore.get(key) ?? null),
  setItem: jest.fn(async (key: string, value: string) => {
    mockStore.set(key, value);
  }),
  removeItem: jest.fn(async (key: string) => {
    mockStore.delete(key);
  }),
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

const checkVersionMock = updateService.checkVersion as jest.Mock;

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("第26轮 updateStore", () => {
  beforeEach(() => {
    mockStore.clear();
    jest.clearAllMocks();
    useUpdateStore.setState({
      updateAvailable: false,
      remoteVersion: "",
      downloadUrl: "",
      error: null,
      lastCheckTime: 0,
      skipVersion: null,
      showUpdateModal: false,
      isLatestVersion: false,
      isInitialized: false,
    });
  });

  it("lastCheckTime 存坏（非数字）时按从未检查过处理，不写 NaN", async () => {
    mockStore.set("update_last_check_time", "abc");
    await initUpdateStore();
    expect(useUpdateStore.getState().lastCheckTime).toBe(0);
    expect(useUpdateStore.getState().isInitialized).toBe(true);
  });

  it("lastCheckTime 在未来时按从未检查过处理，自动检查不被长期挡住", async () => {
    mockStore.set(
      "update_last_check_time",
      String(Date.now() + 7 * 24 * 60 * 60 * 1000),
    );
    await initUpdateStore();
    expect(useUpdateStore.getState().lastCheckTime).toBe(0);
  });

  it("lastCheckTime 是正常过去时间时原样读回", async () => {
    const past = Date.now() - 60_000;
    mockStore.set("update_last_check_time", String(past));
    await initUpdateStore();
    expect(useUpdateStore.getState().lastCheckTime).toBe(past);
  });

  it("并发检查：先发的慢结果后到不能覆盖后发的新结果", async () => {
    const first = deferred<{ version: string; downloadUrl: string }>();
    const second = deferred<{ version: string; downloadUrl: string }>();
    checkVersionMock
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    const p1 = useUpdateStore.getState().checkForUpdate(true);
    const p2 = useUpdateStore.getState().checkForUpdate(false);
    second.resolve({ version: "1.7.42", downloadUrl: "https://x/42.apk" });
    await p2;
    first.resolve({ version: "1.7.41", downloadUrl: "https://x/41.apk" });
    await p1;

    expect(useUpdateStore.getState().remoteVersion).toBe("1.7.42");
    expect(useUpdateStore.getState().downloadUrl).toBe("https://x/42.apk");
    expect(useUpdateStore.getState().updateAvailable).toBe(true);
  });

  it("并发检查：先发的慢失败后到不能清掉后发发现的更新", async () => {
    const first = deferred<{ version: string; downloadUrl: string }>();
    const second = deferred<{ version: string; downloadUrl: string }>();
    checkVersionMock
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    const p1 = useUpdateStore.getState().checkForUpdate(true);
    const p2 = useUpdateStore.getState().checkForUpdate(false);
    second.resolve({ version: "1.7.41", downloadUrl: "https://x/41.apk" });
    await p2;
    first.reject(new Error("network down"));
    await p1;

    expect(useUpdateStore.getState().updateAvailable).toBe(true);
    expect(useUpdateStore.getState().remoteVersion).toBe("1.7.41");
    expect(useUpdateStore.getState().error).toBeNull();
  });

  it("AsyncStorage 未被 mock 污染（sanity）", async () => {
    await AsyncStorage.setItem("k", "v");
    expect(await AsyncStorage.getItem("k")).toBe("v");
  });
});
