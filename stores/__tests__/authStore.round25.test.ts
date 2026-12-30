// 第 25 轮回归测试：checkLoginStatus 的失败缓存/并发去重不分服务器、
// restoreSession 失败路径不查会话代次。
//
// 1) 配置拉取失败后 30 秒内换了服务器地址，checkLoginStatus 直接被旧
//    服务器的失败缓存挡下，新服务器永远不查登录态（_layout 只在
//    apiBaseUrl 变化时触发一次，错过就没人再触发）。
// 2) 旧服务器的 checkLoginStatus 在飞时换地址，新地址的调用被并发去重
//    吞掉，返回旧检查的 Promise，新服务器同样没人查。
// 3) restoreSession 在飞时用户退出、又手动登录成功，自动登录迟到失败
//    会清掉 authCookies 标记并把 isLoggedIn 打回 false，手动登录被踢。
import useAuthStore from "../authStore";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { api } from "@/services/api";
import { LoginCredentialsManager } from "@/services/storage";

jest.mock("@/services/api", () => ({
  api: {
    logout: jest.fn(),
    login: jest.fn(),
    setSessionRestorer: jest.fn(),
  },
}));

jest.mock("@/services/storage", () => ({
  LoginCredentialsManager: {
    get: jest.fn(async () => null),
    clear: jest.fn(async () => undefined),
  },
}));

// settingsStore mock：serverConfig / fetchServerConfig 行为由测试控制
const mockSettingsState: {
  serverConfig: { StorageType: string } | null;
  isLoadingServerConfig: boolean;
  fetchServerConfig: jest.Mock;
} = {
  serverConfig: null,
  isLoadingServerConfig: false,
  fetchServerConfig: jest.fn(async () => undefined),
};
jest.mock("../settingsStore", () => ({
  useSettingsStore: {
    getState: () => mockSettingsState,
  },
  getServerConfigPromise: jest.fn(() => null),
}));

jest.mock("react-native-toast-message", () => ({
  __esModule: true,
  default: { show: jest.fn() },
}), { virtual: true });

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

const apiLoginMock = api.login as jest.Mock;
const apiLogoutMock = api.logout as jest.Mock;
const credsGetMock = LoginCredentialsManager.get as jest.Mock;
const asyncRemoveMock = AsyncStorage.removeItem as jest.Mock;

const flush = async () => {
  for (let i = 0; i < 20; i++) {
    await new Promise<void>((resolve) => setImmediate(() => resolve()));
  }
};

describe("authStore 第25轮：登录检查按服务器隔离", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    useAuthStore.setState({ isLoggedIn: false, isLoginModalVisible: false });
    mockSettingsState.serverConfig = null;
    mockSettingsState.isLoadingServerConfig = false;
    mockSettingsState.fetchServerConfig = jest.fn(async () => undefined);
    credsGetMock.mockResolvedValue(null);
    (AsyncStorage.getItem as jest.Mock).mockResolvedValue(null);
  });

  it("旧服务器配置失败后换地址：新服务器的登录检查不被失败缓存挡下", async () => {
    jest.useFakeTimers();
    try {
      // 旧服务器：配置拉不到（fetch 后 serverConfig 仍为 null），重试 3 次后失败并写失败缓存
      const failCheck = useAuthStore.getState().checkLoginStatus("https://old.example.com");
      await jest.advanceTimersByTimeAsync(10_000);
      await failCheck;
      expect(useAuthStore.getState().isLoggedIn).toBe(false);

      // 换到新服务器：配置能拉到（localstorage 无密码，login 直接 ok）
      mockSettingsState.fetchServerConfig = jest.fn(async () => {
        mockSettingsState.serverConfig = { StorageType: "localstorage" };
      });
      apiLoginMock.mockResolvedValue({ ok: true });

      await useAuthStore.getState().checkLoginStatus("https://new.example.com");

      // 旧实现：30 秒失败缓存不分服务器，直接 return，login 从未被调
      expect(apiLoginMock).toHaveBeenCalled();
      expect(useAuthStore.getState().isLoggedIn).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it("旧服务器检查在飞时换地址：新地址的检查不被并发去重吞掉", async () => {
    mockSettingsState.serverConfig = { StorageType: "localstorage" };
    let releaseFirstLogin!: (v: { ok: boolean }) => void;
    apiLoginMock
      .mockImplementationOnce(
        () => new Promise<{ ok: boolean }>((res) => { releaseFirstLogin = res; }),
      )
      .mockResolvedValue({ ok: true });

    const checkOld = useAuthStore.getState().checkLoginStatus("https://old2.example.com");
    await flush();
    expect(apiLoginMock).toHaveBeenCalledTimes(1);

    // 旧检查还在飞（login 未返回）时换地址触发新检查
    const checkNew = useAuthStore.getState().checkLoginStatus("https://new2.example.com");
    await flush();

    // 旧服务器登录明确失败；新服务器应随后自己查一遍并登录成功
    releaseFirstLogin({ ok: false });
    await checkOld;
    await checkNew;

    expect(apiLoginMock).toHaveBeenCalledTimes(2);
    expect(useAuthStore.getState().isLoggedIn).toBe(true);
  });

  it("退出后手动登录成功，在飞的自动登录迟到失败不清标记不踢下线", async () => {
    credsGetMock.mockResolvedValue({ username: "u", password: "p" });
    let rejectLogin!: (e: Error) => void;
    apiLoginMock.mockImplementation(
      () => new Promise((_res, rej) => { rejectLogin = rej; }),
    );
    apiLogoutMock.mockResolvedValue(undefined);

    const restoreP = useAuthStore.getState().restoreSession();
    await flush();
    expect(apiLoginMock).toHaveBeenCalledTimes(1);

    // 自动登录在飞时退出，随后手动登录成功（标记与状态已写入）
    await useAuthStore.getState().logout();
    useAuthStore.setState({ isLoggedIn: true });
    asyncRemoveMock.mockClear();

    // 自动登录迟到失败：代次已变，不许清手动登录的标记、不许打回未登录
    rejectLogin(new Error("Network request failed"));
    await restoreP;

    expect(asyncRemoveMock).not.toHaveBeenCalledWith("authCookies");
    expect(useAuthStore.getState().isLoggedIn).toBe(true);
  });
});
