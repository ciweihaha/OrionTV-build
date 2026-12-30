import { create } from "zustand";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { api } from "@/services/api";
import { LoginCredentialsManager } from "@/services/storage";
import { useSettingsStore, getServerConfigPromise } from "./settingsStore";
import Toast from "react-native-toast-message";
import { Logger } from "@/utils/Logger";

const logger = Logger.withTag('AuthStore');

// 冷启动网络就绪重试：最大尝试次数与重试间隔（毫秒）
const SERVER_CONFIG_MAX_ATTEMPTS = 3;
const SERVER_CONFIG_RETRY_DELAY_MS = 1000;
// 配置拉取失败缓存（毫秒）：服务器不可达时每次 fetchInitialData 都会
// 串行重试 3 次 × 15 秒并重复弹 Toast；30 秒内失败过就直接跳过重试。
const SERVER_CONFIG_FAILURE_CACHE_MS = 30_000;

// 并发去重：多个请求同时 401 时只触发一次自动登录
let restorePromise: Promise<void> | null = null;
// 会话代次：logout 时 +1，restoreSession 成功写状态前校验代次——
// 退出过程中在飞的自动登录完成时，代次已变，禁止把已退出的用户重新登入。
let sessionGeneration = 0;
// checkLoginStatus 并发去重与失败缓存（都按服务器地址隔离，第 25 轮：
// 旧实现不分地址——旧服务器配置拉取失败后 30 秒内换地址，新服务器的
// 登录检查被失败缓存挡下；旧检查在飞时换地址，新检查被去重吞掉。
// _layout 只在 apiBaseUrl 变化时触发一次，错过就没人再触发，新服务器
// 登录态永远不查。）
let checkLoginPromise: Promise<void> | null = null;
let checkLoginUrl: string | null = null;
let lastConfigFailure: { url: string; at: number } | null = null;

interface AuthState {
  isLoggedIn: boolean;
  isLoginModalVisible: boolean;
  showLoginModal: () => void;
  hideLoginModal: () => void;
  checkLoginStatus: (apiBaseUrl?: string) => Promise<void>;
  // 用已保存的用户名/密码自动重连会话；失败不弹登录框（登录框只由用户手动打开）。
  restoreSession: () => Promise<void>;
  logout: () => Promise<void>;
}

const useAuthStore = create<AuthState>((set, get) => ({
  isLoggedIn: false,
  isLoginModalVisible: false,
  showLoginModal: () => set({ isLoginModalVisible: true }),
  hideLoginModal: () => set({ isLoginModalVisible: false }),
  checkLoginStatus: async (apiBaseUrl?: string) => {
    if (!apiBaseUrl) {
      set({ isLoggedIn: false, isLoginModalVisible: false });
      return;
    }
    // 失败缓存：同一服务器 30 秒内配置拉取失败过，直接跳过（不重试 3 次、
    // 不重复弹 Toast）。换了地址不算——新服务器没失败过，必须查。
    if (
      lastConfigFailure &&
      lastConfigFailure.url === apiBaseUrl &&
      Date.now() - lastConfigFailure.at < SERVER_CONFIG_FAILURE_CACHE_MS
    ) {
      return;
    }
    // 并发去重：切分类/切筛选时多个 fetchInitialData 同时调，只跑一次
    // （与 restoreSession 的 restorePromise 同款）。但在飞的是旧地址的
    // 检查时不能吞掉新地址这次：等旧检查结束后再为新地址跑一遍
    // （串行，避免两边交错写 isLoggedIn）。
    if (checkLoginPromise && checkLoginUrl !== apiBaseUrl) {
      return checkLoginPromise.then(
        () => get().checkLoginStatus(apiBaseUrl),
        () => get().checkLoginStatus(apiBaseUrl),
      );
    }
    if (!checkLoginPromise) {
      checkLoginUrl = apiBaseUrl;
      checkLoginPromise = (async () => {
    try {
      // 确保拿到服务器配置。冷启动时第一次 getServerConfig 请求常因网络栈未就绪而失败，
      // 因此最多重试几次（每次间隔短暂等待），拿到 StorageType 才继续；全部失败才提示。
      // 直接 await 真实请求（不用固定超时轮询），既处理"慢"也处理"第一次失败"。
      let serverConfig = useSettingsStore.getState().serverConfig;
      for (let attempt = 0; attempt < SERVER_CONFIG_MAX_ATTEMPTS && !serverConfig?.StorageType; attempt++) {
        if (attempt > 0) {
          // 重试前短暂等待，给冷启动的网络/服务器一点时间就绪
          await new Promise((resolve) => setTimeout(resolve, SERVER_CONFIG_RETRY_DELAY_MS));
        }
        if (useSettingsStore.getState().isLoadingServerConfig) {
          // 已在加载：直接 await 正在进行的请求 Promise，等它真正完成
          const pending = getServerConfigPromise();
          if (pending) {
            await pending;
          }
        } else {
          // 尚未开始拉取（或上次失败）：主动拉取并等待结果
          await useSettingsStore.getState().fetchServerConfig();
        }
        serverConfig = useSettingsStore.getState().serverConfig;
      }

      if (!serverConfig?.StorageType) {
        // 到这里说明配置确实拉取失败（网络不通/地址错误/接口异常）
        lastConfigFailure = { url: apiBaseUrl, at: Date.now() };
        Toast.show({ type: "error", text1: "请检查网络或者服务器地址是否可用" });
        return;
      }
      // 配置拿到，清本地址的失败缓存（别家的失败记录留着）
      if (lastConfigFailure?.url === apiBaseUrl) {
        lastConfigFailure = null;
      }

      const authToken = await AsyncStorage.getItem('authCookies');
      if (!authToken || authToken.trim() === '') {
        if (serverConfig && serverConfig.StorageType === "localstorage") {
          // 带密码的 localstorage 服务：优先用已保存的密码尝试登录，免得每次
          // 冷启动都要用户手动重输密码；无保存密码时传 undefined，等价于无参登录
          const savedCreds = await LoginCredentialsManager.get();
          const loginResult = await api.login(undefined, savedCreds?.password || undefined).catch(() => {
            // 不自动弹登录框：未登录也能先逛（直播/点播源不依赖登录），
            // 需要登录时用户点首页登录入口手动打开
            set({ isLoggedIn: false });
          });
          if (loginResult && loginResult.ok) {
            set({ isLoggedIn: true });
          } else if (loginResult) {
            // 登录接口明确返回不通过（服务器设了密码）：不自动弹登录框，
            // 留在未登录状态先逛；用户点首页登录入口再手动输密码
            set({ isLoggedIn: false });
          }
        } else {
          // 非 localstorage：需要账号密码。优先用已保存凭据自动重新登录，
          // 会话超时(401)时也能静默续期，重登失败也不自动弹登录框。
          await get().restoreSession();
        }
      } else {
        set({ isLoggedIn: true, isLoginModalVisible: false });
      }
    } catch (error) {
      logger.error("Failed to check login status:", error);
      if (error instanceof Error && error.message === "UNAUTHORIZED") {
        // 会话已过期：用保存的凭据尝试自动重连，失败不自动弹登录框。
        await get().restoreSession();
      } else {
        set({ isLoggedIn: false });
      }
    }
      })().finally(() => {
        checkLoginPromise = null;
        checkLoginUrl = null;
      });
    }
    return checkLoginPromise;
  },
  restoreSession: async () => {
    // 并发去重：多个 401 同时触发时只执行一次自动登录
    if (!restorePromise) {
      restorePromise = (async () => {
        // 代次快照：退出过程中在飞的登录完成时，代次已变，禁止把已退出的
        // 用户重新登入（logout 会让代次 +1）。
        const gen = sessionGeneration;
        const creds = await LoginCredentialsManager.get();
        // 仅密码凭据也可用：localstorage 服务登录时只输密码，LoginModal 保存的
        // 是 {username: "", password}；只有用户名和密码都空才算无可用凭据
        if (!creds || (!creds.username && !creds.password)) {
          // 无可用凭据：不自动弹登录框，用户需要时点首页登录入口手动登录。
          set({ isLoggedIn: false });
          return;
        }
        try {
          // 用保存的用户名/密码自动登录，服务器会在成功时刷新 authCookies。
          // 用户名为空时传 undefined（与 LoginModal 的 localstorage 登录一致），
          // 有用户名的服务仍按原样传用户名，行为不变。
          const result = await api.login(creds.username || undefined, creds.password);
          if (result && result.ok) {
            // 代次已变说明期间用户点了退出：只拦 set 不够——api.login 已成功，
            // 服务端会话已建、cookie 已入 jar、authCookies 标记已重写（logout
            // 清掉的标记又回来了）。必须撤销副作用，否则下次冷启动
            // checkLoginStatus 读到标记直接当已登录，退出失效。api.logout 的
            // finally 会清标记并使服务端会话失效；登出请求本身失败也不影响，
            // 标记清除在 finally 里且自带 try/catch。
            if (gen !== sessionGeneration) {
              await api.logout().catch(() => {});
              return;
            }
            set({ isLoggedIn: true, isLoginModalVisible: false });
          } else {
            throw new Error("UNAUTHORIZED");
          }
        } catch (error) {
          // 代次已变（期间退出了、可能又手动登录成功）：这次迟到的失败
          // 不许清标记、不许打回未登录，否则手动登录会被踢下线（第 25 轮；
          // 成功路径早有代次校验，失败路径此前漏了）。
          if (gen !== sessionGeneration) {
            logger.warn("restoreSession auto-login failed after logout; ignoring stale result.", error);
            return;
          }
          // 自动登录失败：不自动弹登录框（先逛逛），手动入口在首页。
          logger.warn("restoreSession auto-login failed; login modal not auto-shown.", error);
          // 标记清除失败不能阻断状态更新：removeItem 一抛，后面的 set 不执行，
          // 登录态会残留在旧值。
          try {
            await AsyncStorage.removeItem("authCookies");
          } catch (removeError) {
            logger.warn("restoreSession failed to clear authCookies marker", removeError);
          }
          set({ isLoggedIn: false });
        }
      })().finally(() => {
        restorePromise = null;
      });
    }
    return restorePromise;
  },
  logout: async () => {
    // 代次 +1：使退出开始前已在飞的 restoreSession 失效（它完成时
    // 代次对不上，不会把已退出的用户重新登入）。
    sessionGeneration++;
    // 本地退出必须与远程登出解耦：远程请求失败（离线/超时）只记日志，
    // 绝不能阻断本地凭据清除与状态更新——否则用户在断网时退不出去，
    // 且残留的凭据会被 restoreSession 拿去自动重登，等于没有退出。
    try {
      await api.logout();
    } catch (error) {
      logger.error("Remote logout failed, proceeding with local logout:", error);
    }
    try {
      // 清除 SecureStore 中的登录凭据，防止"退出"后仍自动登录
      await LoginCredentialsManager.clear();
    } catch (error) {
      logger.error("Failed to clear saved credentials during logout:", error);
    }
    // 退出后不自动弹登录框：留在当前页先逛，需要时点首页登录入口
    set({ isLoggedIn: false, isLoginModalVisible: false });
  },
}));

// 注册会话恢复回调：API 层遇到 401 时自动重登并重试
api.setSessionRestorer(async () => {
  await useAuthStore.getState().restoreSession();
  return useAuthStore.getState().isLoggedIn;
});

export default useAuthStore;
