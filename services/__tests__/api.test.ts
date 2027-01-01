import { API } from "../api";
import AsyncStorage from "@react-native-async-storage/async-storage";

jest.mock("@react-native-async-storage/async-storage", () => ({
  setItem: jest.fn(async () => undefined),
  getItem: jest.fn(async () => null),
}));

const BASE = "https://example.test";

function makeResponse(status: number, body: any = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: () => null },
    body: undefined,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function abortError() {
  const err = new Error("The user aborted a request.");
  err.name = "AbortError";
  return err;
}

/** fetch 替身：挂起不返回，直到传入的 signal 中止才以 AbortError 拒绝（模拟真实 fetch 的取消行为） */
function pendingUntilAbort(_url: any, opts: any) {
  return new Promise((_resolve, reject) => {
    const signal: AbortSignal | undefined = opts?.signal;
    if (!signal) return; // 无 signal 时永不返回
    if (signal.aborted) {
      reject(abortError());
      return;
    }
    signal.addEventListener("abort", () => reject(abortError()), { once: true });
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(cond: () => boolean, timeoutMs = 1000) {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timeout");
    await sleep(2);
  }
}

describe("API._fetch 取消与 401 重试语义", () => {
  let fetchMock: jest.Mock;
  let api: API;

  beforeEach(() => {
    fetchMock = jest.fn();
    (global as any).fetch = fetchMock;
    api = new API(BASE);
  });

  afterEach(() => {
    api.setSessionRestorer(null);
    jest.clearAllMocks();
  });

  it("① 首次请求阶段取消：请求以中止语义结束，且绝不重试", async () => {
    const restorer = jest.fn(async () => true);
    api.setSessionRestorer(restorer);
    fetchMock.mockImplementation(pendingUntilAbort);

    const caller = new AbortController();
    const promise = (api as any)._fetch("/api/search?q=x", { signal: caller.signal }, 5000);
    await waitFor(() => fetchMock.mock.calls.length === 1);

    caller.abort();
    await expect(promise).rejects.toThrow("The user aborted a request.");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(restorer).not.toHaveBeenCalled();
  });

  it("② 会话恢复等待期间取消：恢复成功也不再发起重试", async () => {
    let resolveRestorer: ((v: boolean) => void) | undefined;
    const restorer = jest.fn(
      () =>
        new Promise<boolean>((res) => {
          resolveRestorer = res;
        })
    );
    api.setSessionRestorer(restorer);
    fetchMock.mockResolvedValue(makeResponse(401));

    const caller = new AbortController();
    const promise = (api as any)._fetch("/api/search?q=x", { signal: caller.signal }, 5000);
    await waitFor(() => restorer.mock.calls.length === 1);

    // 恢复尚在等待时用户取消，随后恢复返回成功
    caller.abort();
    resolveRestorer!(true);

    await expect(promise).rejects.toThrow("The user aborted a request.");
    // 关键断言：取消后绝无第二次 fetch 发出
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("③ 重试阶段取消：在途重试被立即中止，且无第三次请求", async () => {
    api.setSessionRestorer(jest.fn(async () => true));
    fetchMock.mockResolvedValueOnce(makeResponse(401)).mockImplementationOnce(pendingUntilAbort);

    const caller = new AbortController();
    const promise = (api as any)._fetch("/api/search?q=x", { signal: caller.signal }, 5000);
    await waitFor(() => fetchMock.mock.calls.length === 2);

    caller.abort();
    await expect(promise).rejects.toThrow("The user aborted a request.");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const retrySignal = fetchMock.mock.calls[1][1].signal as AbortSignal;
    expect(retrySignal.aborted).toBe(true);
  });

  it("③b 重试阶段取消（超时后换新 signal）：新信号同样受调用方取消联动", async () => {
    // 恢复等待 60ms > 超时 30ms，重试必然走"换新组合 signal"分支
    api.setSessionRestorer(
      jest.fn(async () => {
        await sleep(60);
        return true;
      })
    );
    fetchMock.mockResolvedValueOnce(makeResponse(401)).mockImplementationOnce(pendingUntilAbort);

    const caller = new AbortController();
    const promise = (api as any)._fetch("/api/search?q=x", { signal: caller.signal }, 30);
    await waitFor(() => fetchMock.mock.calls.length === 2);

    const firstSignal = fetchMock.mock.calls[0][1].signal as AbortSignal;
    const retrySignal = fetchMock.mock.calls[1][1].signal as AbortSignal;
    expect(retrySignal).not.toBe(firstSignal);
    expect(firstSignal.aborted).toBe(true); // 因超时中止
    expect(retrySignal.aborted).toBe(false);

    caller.abort();
    await expect(promise).rejects.toThrow("The user aborted a request.");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(retrySignal.aborted).toBe(true); // 调用方取消联动到了新信号
  });

  it("④ 超时（非取消）后 401 恢复重试仍可成功，防把正常重试修死", async () => {
    // 恢复等待 60ms > 超时 30ms：首次 signal 被超时中止，但调用方从未取消
    api.setSessionRestorer(
      jest.fn(async () => {
        await sleep(60);
        return true;
      })
    );
    fetchMock
      .mockResolvedValueOnce(makeResponse(401))
      .mockResolvedValueOnce(makeResponse(200, { ok: true }));

    const caller = new AbortController();
    const response = await (api as any)._fetch("/api/search?q=x", { signal: caller.signal }, 30);

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstSignal = fetchMock.mock.calls[0][1].signal as AbortSignal;
    const retrySignal = fetchMock.mock.calls[1][1].signal as AbortSignal;
    expect(firstSignal.aborted).toBe(true); // 超时导致
    expect(retrySignal).not.toBe(firstSignal); // 重试换了新信号
    expect(retrySignal.aborted).toBe(false);
    expect(caller.signal.aborted).toBe(false);
  });

  it("④b 401 且恢复失败：抛 UNAUTHORIZED，不重试", async () => {
    api.setSessionRestorer(jest.fn(async () => false));
    fetchMock.mockResolvedValue(makeResponse(401));

    await expect((api as any)._fetch("/api/search?q=x", {}, 5000)).rejects.toThrow("UNAUTHORIZED");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("④c OTV-4 超时（无调用方取消）仍走 REQUEST_TIMEOUT", async () => {
    // pendingUntilAbort 监听 _fetch 组合的超时信号：超时中止后 fetch 以 AbortError
    // 拒绝，调用方未取消时 _fetch 将其转为 REQUEST_TIMEOUT，与调用方取消区分。
    fetchMock.mockImplementation(pendingUntilAbort);
    const promise = (api as any)._fetch("/api/search?q=x", {}, 30);
    await expect(promise).rejects.toThrow(/^REQUEST_TIMEOUT/);
  });

  it("⑤ 401 重试用全新超时预算：首次请求 + 恢复已耗大半预算，重试仍有完整预算", async () => {
    // 超时 1000ms：首次 fetch 耗时 800ms 返回 401，恢复耗时 100ms，
    // 重试 fetch 需 500ms。旧代码复用首次 signal（计时器在 1000ms 触发，
    // 重试开始时只剩 100ms）→ 重试被超时中止；新代码每次重试都换新
    // 控制器（完整 1000ms 预算）→ 重试成功。
    api.setSessionRestorer(
      jest.fn(async () => {
        await sleep(100);
        return true;
      })
    );
    // 信号感知的延迟响应：signal 中止时立即以 AbortError 拒绝（模拟真实 fetch）
    const delayedResponse = (ms: number, status: number, body: any = {}) => (_url: any, opts: any) =>
      new Promise((resolve, reject) => {
        const signal: AbortSignal | undefined = opts?.signal;
        const timer = setTimeout(() => resolve(makeResponse(status, body)), ms);
        if (signal) {
          if (signal.aborted) {
            clearTimeout(timer);
            reject(abortError());
            return;
          }
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              reject(abortError());
            },
            { once: true }
          );
        }
      });
    fetchMock
      .mockImplementationOnce(delayedResponse(800, 401))
      .mockImplementationOnce(delayedResponse(500, 200, { ok: true }));

    const response = await (api as any)._fetch("/api/search?q=x", {}, 1000);
    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstSignal = fetchMock.mock.calls[0][1].signal as AbortSignal;
    const retrySignal = fetchMock.mock.calls[1][1].signal as AbortSignal;
    expect(retrySignal).not.toBe(firstSignal);
  }, 10000);
});

describe("API.searchVideos 取消", () => {
  let fetchMock: jest.Mock;
  let api: API;

  beforeEach(() => {
    fetchMock = jest.fn();
    (global as any).fetch = fetchMock;
    api = new API(BASE);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it("调用方取消时以 AbortError 拒绝，不走超时分支", async () => {
    fetchMock.mockImplementation(pendingUntilAbort);
    const caller = new AbortController();
    const promise = api.searchVideos("test", caller.signal);
    await waitFor(() => fetchMock.mock.calls.length === 1);
    caller.abort();
    await expect(promise).rejects.toMatchObject({ name: "AbortError" });
  });

  it("不传 signal 时正常返回结果", async () => {
    fetchMock.mockResolvedValue(makeResponse(200, { results: [{ id: "1", title: "t" }] }));
    const res = await api.searchVideos("test");
    expect(res.results).toHaveLength(1);
    expect(fetchMock.mock.calls[0][0]).toContain("/api/search?q=test");
  });
});

describe("API.searchVideo 缺 results 字段（第 44 轮）", () => {
  let fetchMock: jest.Mock;
  let api: API;

  beforeEach(() => {
    fetchMock = jest.fn();
    (global as any).fetch = fetchMock;
    api = new API(BASE);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it("服务端返回不含 results 的对象时返回空结果，不抛 TypeError", async () => {
    fetchMock.mockResolvedValue(makeResponse(200, { error: "no results" }));
    const res = await api.searchVideo("蜘蛛侠", "res1");
    expect(res).toEqual({ results: [] });
  });

  it("results 为非数组时同样返回空结果", async () => {
    fetchMock.mockResolvedValue(makeResponse(200, { results: "oops" }));
    const res = await api.searchVideo("蜘蛛侠", "res1");
    expect(res).toEqual({ results: [] });
  });
});

describe("API URL 参数编码", () => {
  let fetchMock: jest.Mock;
  let api: API;

  beforeEach(() => {
    fetchMock = jest.fn(async () => makeResponse(200, { success: true }));
    (global as any).fetch = fetchMock;
    api = new API(BASE);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it("⑤ deleteSearchHistory 对含 &、#、空格、中文的 keyword 正确编码", async () => {
    const keyword = "a&b#c 中文 x";
    await api.deleteSearchHistory(keyword);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(
      `${BASE}/api/searchhistory?keyword=${encodeURIComponent(keyword)}`
    );
    // 裸拼会把 & 变成第二个参数、# 变成片段，这里确保两者都已被转义
    expect(fetchMock.mock.calls[0][0]).toContain("keyword=a%26b%23c%20");
  });

  it("⑤ getVideoDetail 对含 &、#、空格、中文的 source/id 正确编码", async () => {
    const source = "src&1";
    const id = "id #2 中文";
    await api.getVideoDetail(source, id);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(
      `${BASE}/api/detail?source=${encodeURIComponent(source)}&id=${encodeURIComponent(id)}`
    );
    expect(fetchMock.mock.calls[0][0]).toContain("source=src%261");
    expect(fetchMock.mock.calls[0][0]).toContain("id=id%20%232%20");
  });
});

describe("API.getAggCategory 重试语义（第 29 轮）", () => {
  let fetchMock: jest.Mock;
  let api: API;

  beforeEach(() => {
    fetchMock = jest.fn();
    (global as any).fetch = fetchMock;
    api = new API(BASE);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it("4xx 切备源：主源 404 后试备源，备源仍 404 才抛（共 2 次）", async () => {
    fetchMock.mockResolvedValue(makeResponse(404, { code: 0, list: [] }));
    await expect(api.getAggCategory(1, 1)).rejects.toThrow("HTTP error! status: 404");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][0]).toContain("ysp.ciweihaha.dpdns.org/agg");
  });

  it("5xx 重试：两次 500 后 200 成功，共发 3 次请求", async () => {
    fetchMock
      .mockResolvedValueOnce(makeResponse(500, {}))
      .mockResolvedValueOnce(makeResponse(500, {}))
      .mockResolvedValueOnce(makeResponse(200, { code: 1, list: [{ vod_id: "1", vod_name: "影片" }] }));
    const res = await api.getAggCategory(1, 1);
    expect(res.code).toBe(1);
    expect(res.list).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  }, 10000);

  it("fetch 超时 AbortError 要重试：调用方未取消时超时是链路错误不是取消", async () => {
    // 第 13 轮 M1：15 秒超时 abort 也产生 AbortError，旧代码用 isCancelError
    // 判，直接抛了，重试形同虚设。调用方 signal 未 abort 时应重试。
    const timeoutErr = new Error("The operation was aborted");
    timeoutErr.name = "AbortError";
    fetchMock
      .mockRejectedValueOnce(timeoutErr)
      .mockResolvedValueOnce(makeResponse(200, { code: 1, list: [{ vod_id: "1", vod_name: "影片" }] }));
    const res = await api.getAggCategory(1, 1);
    expect(res.code).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  }, 10000);

  it("调用方取消不重试：fetch 中 signal 已 abort 时 AbortError 直接抛", async () => {
    const controller = new AbortController();
    const cancelErr = new Error("The user aborted a request.");
    cancelErr.name = "AbortError";
    fetchMock.mockImplementationOnce(() => {
      controller.abort();
      return Promise.reject(cancelErr);
    });
    await expect(api.getAggCategory(1, 1, undefined, controller.signal)).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("API.logout 登录标记清理（第 30 轮）", () => {
  let fetchMock: jest.Mock;
  let api: API;

  beforeEach(() => {
    fetchMock = jest.fn();
    (global as any).fetch = fetchMock;
    api = new API(BASE);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it("远程登出失败（断网）也清掉 authCookies 标记，不留着下次自动登录", async () => {
    fetchMock.mockRejectedValue(new Error("Network request failed"));
    await expect(api.logout()).rejects.toThrow("Network request failed");
    expect(AsyncStorage.setItem).toHaveBeenCalledWith("authCookies", "");
  });

  it("远程登出成功时清标记并返回结果", async () => {
    fetchMock.mockResolvedValue(makeResponse(200, { ok: true }));
    const res = await api.logout();
    expect(res.ok).toBe(true);
    expect(AsyncStorage.setItem).toHaveBeenCalledWith("authCookies", "");
  });
});

describe("API.getAggCategory 地区 / 年代筛选", () => {
  let fetchMock: jest.Mock;
  let api: API;

  beforeEach(() => {
    fetchMock = jest.fn();
    (global as any).fetch = fetchMock;
    api = new API(BASE);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  const aggOk = () => makeResponse(200, { code: 1, list: [{ vod_id: "1" }] });

  it("不传 filters 时 URL 与原来一致，不含 area/year 参数", async () => {
    fetchMock.mockResolvedValue(aggOk());
    await api.getAggCategory(1, 1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = fetchMock.mock.calls[0][0] as string;
    expect(url).toBe("https://okys-agg.208526382.workers.dev/agg?ac=videolist&t=1&pg=1");
  });

  it("主源 workers.dev 失败时自动切备源 ysp dpdns", async () => {
    fetchMock
      .mockRejectedValueOnce(new TypeError("Network request failed"))
      .mockResolvedValue(aggOk());
    const res = await api.getAggCategory(1, 1);
    expect(res.code).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toContain("okys-agg.208526382.workers.dev/agg");
    expect(fetchMock.mock.calls[1][0]).toContain("ysp.ciweihaha.dpdns.org/agg");
  });

  it("传 area 时 URL 带编码后的 area 参数", async () => {
    fetchMock.mockResolvedValue(aggOk());
    await api.getAggCategory(1, 1, { area: "中国大陆" });
    const url = fetchMock.mock.calls[0][0] as string;
    expect(url).toContain(`area=${encodeURIComponent("中国大陆")}`);
    expect(url).not.toContain("year=");
  });

  it("传 year 时 URL 带 year 参数", async () => {
    fetchMock.mockResolvedValue(aggOk());
    await api.getAggCategory(2, 3, { year: "2024" });
    const url = fetchMock.mock.calls[0][0] as string;
    expect(url).toContain("t=2&pg=3&year=2024");
    expect(url).not.toContain("area=");
  });

  it("area 与 year 组合时两个参数都有", async () => {
    fetchMock.mockResolvedValue(aggOk());
    await api.getAggCategory(1, 1, { area: "美国", year: "2024" });
    const url = fetchMock.mock.calls[0][0] as string;
    expect(url).toContain(`area=${encodeURIComponent("美国")}`);
    expect(url).toContain("year=2024");
  });

  it("filters 为空对象时与不传一致", async () => {
    fetchMock.mockResolvedValue(aggOk());
    await api.getAggCategory(1, 1, {});
    const url = fetchMock.mock.calls[0][0] as string;
    expect(url).toBe("https://okys-agg.208526382.workers.dev/agg?ac=videolist&t=1&pg=1");
  });

  it("传 lang / order 时 URL 带这两个参数（服务端可靠支持）", async () => {
    fetchMock.mockResolvedValue(aggOk());
    await api.getAggCategory(1, 1, { lang: "日语", order: "最新" });
    const url = fetchMock.mock.calls[0][0] as string;
    expect(url).toContain(`lang=${encodeURIComponent("日语")}`);
    expect(url).toContain("order=%E6%9C%80%E6%96%B0");
  });

  it("四项全选时 URL 只含 area/year/lang/order（cate/score 不提供、不拼参数）", async () => {
    fetchMock.mockResolvedValue(aggOk());
    await api.getAggCategory(1, 1, { area: "日本", year: "2024", lang: "日语", order: "最新" });
    const url = fetchMock.mock.calls[0][0] as string;
    expect(url).toBe(
      "https://okys-agg.208526382.workers.dev/agg?ac=videolist&t=1&pg=1" +
        `&area=${encodeURIComponent("日本")}&year=2024` +
        `&lang=${encodeURIComponent("日语")}&order=${encodeURIComponent("最新")}`,
    );
    expect(url).not.toContain("cate=");
    expect(url).not.toContain("score=");
  });
});

describe("API.getAggCategory filters 字典归一化（v1.7.8 真机复现）", () => {
  let fetchMock: jest.Mock;
  let api: API;

  beforeEach(() => {
    fetchMock = jest.fn();
    (global as any).fetch = fetchMock;
    api = new API(BASE);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  // 线上实测：filters 是按分类 id 分组的对象 {"1": [...]}，不是数组。
  // 旧代码原样透传，store 的 filterServerReliableGroups 一调 .filter
  // 就抛 TypeError: undefined is not a function，首页永远加载失败。
  const dictFilters = {
    "1": [
      { key: "cate", name: "类型", value: [{ n: "全部", v: "" }] },
      { key: "area", name: "地区", value: [{ n: "全部", v: "" }] },
    ],
    "2": [{ key: "area", name: "地区", value: [{ n: "全部", v: "" }] }],
  };

  it("字典 filters 取当前分类那一组返回数组", async () => {
    fetchMock.mockResolvedValue(
      makeResponse(200, { code: 1, list: [{ vod_id: "1" }], filters: dictFilters }),
    );
    const res = await api.getAggCategory(1, 1);
    expect(Array.isArray(res.filters)).toBe(true);
    expect(res.filters).toHaveLength(2);
    expect((res.filters as any[])[0].key).toBe("cate");
  });

  it("字典里多组时只取请求分类那一组，不混进别的分类", async () => {
    fetchMock.mockResolvedValue(
      makeResponse(200, { code: 1, list: [{ vod_id: "1" }], filters: dictFilters }),
    );
    const res = await api.getAggCategory(2, 1);
    expect(res.filters).toHaveLength(1);
    expect((res.filters as any[])[0].key).toBe("area");
  });

  it("数组 filters 清洗后保留（空选项组剔除）", async () => {
    const arr = [{ key: "area", name: "地区", value: [{ n: "全部", v: "" }] }];
    fetchMock.mockResolvedValue(makeResponse(200, { code: 1, list: [], filters: arr }));
    const res = await api.getAggCategory(1, 1);
    expect(res.filters).toEqual(arr);
  });

  it("字典里没有请求分类的键时把所有组拼起来兜底", async () => {
    fetchMock.mockResolvedValue(
      makeResponse(200, { code: 1, list: [], filters: { "9": [{ key: "area", name: "地区", value: [{ n: "全部", v: "" }] }] } }),
    );
    const res = await api.getAggCategory(1, 1);
    expect(res.filters).toHaveLength(1);
  });

  it("filters 缺失或不是对象时返回空数组，不抛错", async () => {
    fetchMock.mockResolvedValue(makeResponse(200, { code: 1, list: [] }));
    expect((await api.getAggCategory(1, 1)).filters).toBeUndefined();
    fetchMock.mockResolvedValue(makeResponse(200, { code: 1, list: [], filters: "bad" }));
    expect((await api.getAggCategory(1, 1)).filters).toEqual([]);
  });
});

describe("API._fetch Expo 原生 fetch 取消错误识别（1.6.7 实测 bug）", () => {
  let fetchMock: jest.Mock;
  let api: API;

  beforeEach(() => {
    fetchMock = jest.fn();
    (global as any).fetch = fetchMock;
    api = new API(BASE);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  // Expo 原生 fetch 的取消错误形状：FetchError extends Error，name 是 "Error"，
  // message 带 "fetch failed: " 前缀（见 node_modules/expo/build/winter/fetch/FetchErrors.js）。
  function expoCancelError() {
    return new Error("fetch failed: Fetch request has been canceled");
  }

  it("超时中止时 Expo 取消错误转为 REQUEST_TIMEOUT，不再原样抛给调用方", async () => {
    fetchMock.mockRejectedValue(expoCancelError());
    await expect((api as any)._fetch("/api/search/resources", {}, 5000)).rejects.toThrow(
      /^REQUEST_TIMEOUT/
    );
  });

  it("调用方取消时 Expo 取消错误转为 AbortError，不伪装成超时", async () => {
    fetchMock.mockRejectedValue(expoCancelError());
    const caller = new AbortController();
    caller.abort();
    await expect(
      (api as any)._fetch("/api/search/resources", { signal: caller.signal }, 5000)
    ).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("API.getResources 超时重试一次（1.6.7 实测 bug）", () => {
  let fetchMock: jest.Mock;
  let api: API;

  beforeEach(() => {
    fetchMock = jest.fn();
    (global as any).fetch = fetchMock;
    api = new API(BASE);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it("首次超时、第二次成功：共发 2 次请求，返回资源列表", async () => {
    fetchMock
      .mockRejectedValueOnce(abortError())
      .mockResolvedValueOnce(makeResponse(200, [{ key: "a", api: "u", name: "n" }]));
    const res = await api.getResources();
    expect(res).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  }, 10000);

  it("两次都超时：抛 REQUEST_TIMEOUT，共发 2 次请求", async () => {
    fetchMock.mockRejectedValue(abortError());
    await expect(api.getResources()).rejects.toThrow(/^REQUEST_TIMEOUT/);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  }, 10000);

  it("调用方取消不重试：一次请求后即以 AbortError 拒绝", async () => {
    fetchMock.mockRejectedValue(abortError());
    const caller = new AbortController();
    caller.abort();
    await expect(api.getResources(caller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("API 空响应体不抛 TypeError", () => {
  let fetchMock: jest.Mock;
  let api: API;

  beforeEach(() => {
    fetchMock = jest.fn();
    (global as any).fetch = fetchMock;
    api = new API(BASE);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  // 空响应体：readJsonLimited 返回 null（见 api.ts 空体注释）。
  function emptyBodyResponse() {
    return {
      status: 200,
      ok: true,
      headers: { get: () => null },
      body: undefined,
      text: async () => "",
    } as unknown as Response;
  }

  it("searchVideo 空响应体时返回空结果，不抛 TypeError", async () => {
    fetchMock.mockResolvedValue(emptyBodyResponse());
    const res = await api.searchVideo("蜘蛛侠", "res1");
    expect(res).toEqual({ results: [] });
  });

  it("getResources 空响应体时返回空数组，不返回 null", async () => {
    fetchMock.mockResolvedValue(emptyBodyResponse());
    const res = await api.getResources();
    expect(res).toEqual([]);
  });
});

describe("API.getAggCategory 取消与确定性错误（第 4 轮）", () => {
  let fetchMock: jest.Mock;
  let api: API;

  beforeEach(() => {
    fetchMock = jest.fn();
    (global as any).fetch = fetchMock;
    api = new API(BASE);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it("已中止的 signal：直接抛 AbortError，不发请求", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(api.getAggCategory(1, 1, undefined, controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("退避期间取消：不发第二次请求", async () => {
    fetchMock.mockResolvedValueOnce(makeResponse(500, {}));
    const controller = new AbortController();
    const promise = api.getAggCategory(1, 1, undefined, controller.signal);
    await waitFor(() => fetchMock.mock.calls.length === 1);
    // 退避是 1 秒，100ms 后取消
    await sleep(100);
    controller.abort();
    await expect(promise).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  }, 10000);

  it("AGG_INVALID_RESPONSE 切备源：主备都无效才抛（共 2 次）", async () => {
    fetchMock.mockResolvedValue(makeResponse(200, { code: 0, list: [] }));
    await expect(api.getAggCategory(1, 1)).rejects.toThrow("AGG_INVALID_RESPONSE");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("JSON 损坏（SyntaxError）切备源：主备都坏才抛（共 2 次）", async () => {
    fetchMock.mockResolvedValue({
      status: 200,
      ok: true,
      headers: { get: () => null },
      body: undefined,
      text: async () => "{invalid json",
    } as unknown as Response);
    await expect(api.getAggCategory(1, 1)).rejects.toThrow(SyntaxError);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
