import AsyncStorage from "@react-native-async-storage/async-storage";
import { utf8ByteLength } from "../utils/utf8ByteLength";
import type { ServerReliableFilterKey } from "@/utils/categoryFilters";

// region: --- Interface Definitions ---
export interface DoubanItem {
  title: string;
  poster: string;
  rate?: string;
}

export interface DoubanResponse {
  code: number;
  message: string;
  list: DoubanItem[];
}

// --- OrionTV CMS 分类筛选（直连 agg，不走 MoonTV baseURL / 401 重登）---
// 筛选全部以服务端为准，不做任何客户端过滤：
// 2026-11-17 agg 实测，服务端可靠支持 area/year/lang/order；
// cate（类型）与 score（评分）服务端处理不可靠（cate=科幻只回 2 条、
// score=9分以上回 0 条），故不作为筛选选项提供——面板里不出现这两组，
// 服务端有的就筛，没有就算了。
// 服务端可靠处理的筛选键见 utils/categoryFilters.SERVER_RELIABLE_FILTER_KEYS。

/** CMS 筛选值：只含服务端可靠处理的 4 项；"" = 全部（不拼参数）。 */
export type AggFilters = Record<ServerReliableFilterKey, string>;

export interface AggFilterOption {
  n: string;
  v: string;
}

// 服务端下发的筛选组：key 是服务端原样返回的 6 种之一（含 cate/score，
// 面板只渲染其中服务端可靠的 4 组，见 utils/categoryFilters.filterServerReliableGroups）。
export interface AggFilterGroup {
  key: "cate" | "area" | "year" | "lang" | "score" | "order";
  name: string;
  value: AggFilterOption[];
}

/** 面板渲染用的筛选组：key 只含服务端可靠的 4 项（store 已滤掉 cate/score 组）。 */
export type ReliableAggFilterGroup = Omit<AggFilterGroup, "key"> & { key: ServerReliableFilterKey };

export interface AggVideoItem {
  vod_id: string;
  vod_name: string;
  vod_pic: string;
  vod_year?: string;
  vod_area?: string;
  vod_lang?: string;
  vod_class?: string;
  vod_douban_score?: string;
  vod_remarks?: string;
  type_name?: string;
}

export interface AggCategoryResponse {
  code: number;
  msg: string;
  page: number;
  pagecount: number;
  limit: number;
  total: number;
  list: AggVideoItem[];
  class?: { type_id: number; type_name: string }[];
  // 服务端下发的筛选维度（供首页筛选面板渲染，不得硬编码选项）。
  // 注意线上的实际形状是按分类 id 分组的对象 {"1": [...], "2": [...]}，
  // 不是数组（2026-11-18 真机实测：直接当数组 .filter 会抛
  // TypeError: undefined is not a function，首页永远加载失败）。
  // getAggCategory 返回前已归一化成当前分类的数组，下游只见数组。
  filters?: AggFilterGroup[] | Record<string, AggFilterGroup[]>;
}

/** getAggCategory 返回的形状：filters 已归一化成数组，下游只见数组。 */
export type NormalizedAggCategoryResponse = Omit<AggCategoryResponse, "filters"> & {
  filters?: AggFilterGroup[];
};

/**
 * agg filters 归一化：服务端下发的是按分类 id 分组的对象
 * {"1": [...], "2": [...]}，不是数组。取当前分类的那一组；键对不上时
 * 把字典里所有数组拼起来兜底；不是数组也不是对象时返回空数组。
 * 绝不能把原样对象透传给下游——filterServerReliableGroups 的 .filter
 * 会在对象上抛 TypeError，首页列表直接加载失败（v1.7.7 真机复现）。
 */
// 筛选组条目清洗：归一化此前只解决“对象还是数组”的形状，条目原样透传——
// 组里混进 null 时下游 filterServerReliableGroups 读 g.key 直接 TypeError，
// 首页加载失败；value 非数组/选项为 null 时面板渲染 item.n 同样崩；
// 同 key 重复组会让面板 React key 撞车；选项无封顶时 2MB 响应可塞数万个
// 按钮进横向列表。在 API 边界统一清洗（与 list 条目同款做法），下游只见
// 干净组：只认已知 6 个 key、同 key 只留第一组、每组选项封顶、
// 同组同 v 只留第一个、n/v 归一化为字符串。
const AGG_FILTER_GROUP_KEYS = new Set(["cate", "area", "year", "lang", "score", "order"]);
const MAX_FILTER_OPTIONS_PER_GROUP = 200;

function sanitizeAggFilterGroups(raw: unknown): AggFilterGroup[] {
  if (!Array.isArray(raw)) return [];
  const seenKeys = new Set<string>();
  const out: AggFilterGroup[] = [];
  for (const group of raw) {
    if (!group || typeof group !== "object" || Array.isArray(group)) continue;
    const g = group as Record<string, unknown>;
    const key = typeof g.key === "string" ? g.key : "";
    if (!AGG_FILTER_GROUP_KEYS.has(key) || seenKeys.has(key)) continue;
    if (!Array.isArray(g.value)) continue;
    const seenValues = new Set<string>();
    const options: AggFilterOption[] = [];
    for (const opt of g.value) {
      if (options.length >= MAX_FILTER_OPTIONS_PER_GROUP) break;
      if (!opt || typeof opt !== "object" || Array.isArray(opt)) continue;
      const o = opt as Record<string, unknown>;
      const n =
        typeof o.n === "string" ? o.n.trim()
        : typeof o.n === "number" && Number.isFinite(o.n) ? String(o.n)
        : "";
      if (!n) continue;
      const v =
        typeof o.v === "string" ? o.v
        : typeof o.v === "number" && Number.isFinite(o.v) ? String(o.v)
        : "";
      if (seenValues.has(v)) continue;
      seenValues.add(v);
      options.push({ n, v });
    }
    if (options.length === 0) continue;
    seenKeys.add(key);
    const name = typeof g.name === "string" && g.name.trim() ? g.name.trim() : key;
    out.push({ key: key as AggFilterGroup["key"], name, value: options });
  }
  return out;
}

export function normalizeAggFilterGroups(filters: unknown, t: number): AggFilterGroup[] {
  if (Array.isArray(filters)) return sanitizeAggFilterGroups(filters);
  if (filters && typeof filters === "object") {
    const byType = (filters as Record<string, unknown>)[String(t)];
    if (Array.isArray(byType)) return sanitizeAggFilterGroups(byType);
    const all: unknown[] = [];
    for (const v of Object.values(filters as Record<string, unknown>)) {
      if (Array.isArray(v)) all.push(...v);
    }
    return sanitizeAggFilterGroups(all);
  }
  return [];
}

// agg 地址固定，不放进用户可改的设置项，避免误改后分类加载失败。
// 2026-12-28：vod 子域名断开后主源改走 okys-agg workers.dev，
// ysp dpdns 作备用（getAggCategory 重试时自动切换，见下）。
const AGG_BASE_URL = "https://okys-agg.208526382.workers.dev/agg";
const AGG_BACKUP_BASE_URL = "https://ysp.ciweihaha.dpdns.org/agg";
// 三次尝试的主/备顺序：主 -> 备 -> 主。主源断开时第二次就切备源，
// 不必等主源重试两次；备源也抖动时第三次再回主源。
const AGG_ATTEMPT_BASE_URLS = [AGG_BASE_URL, AGG_BACKUP_BASE_URL, AGG_BASE_URL];

// getImageSource 的 URL 记忆缓存：海报 URL 总量不大，500 条上限防无界增长
const IMAGE_SOURCE_CACHE_MAX = 500;
const imageSourceCache = new Map<string, { uri: string; headers?: Record<string, string> }>();

/**
 * 取消错误识别：不同 fetch 实现的取消错误形状不一样，不能只判 name。
 * - whatwg-fetch / 浏览器：DOMException，name 为 "AbortError"（Hermes 下
 *   DOMException 回退实现继承 Error，但不要依赖 instanceof）；
 * - Expo 原生 fetch（真机实际用的）：FetchError extends Error，name 是
 *   "Error"，message 是 "fetch failed: Fetch request has been canceled"。
 * 因此 name === "AbortError" 或 message 含 abort/cancel 都算取消。
 * 注意：只判断“请求是否被取消”，超时与调用方取消的区分仍由调用方
 * 结合 signal.aborted 做（见 _fetch 的 OTV-4 注释）。
 */
export function isCancelError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { name, message } = error as { name?: unknown; message?: unknown };
  if (name === "AbortError") return true;
  if (typeof message === "string" && /abort|cancel/i.test(message)) return true;
  return false;
}

export interface VideoDetail {
  id: string;
  title: string;
  poster: string;
  source: string;
  source_name: string;
  desc?: string;
  type?: string;
  year?: string;
  area?: string;
  director?: string;
  actor?: string;
  remarks?: string;
}

export interface SearchResult {
  id: number;
  title: string;
  poster: string;
  episodes: string[];
  source: string;
  source_name: string;
  class?: string;
  year: string;
  desc?: string;
  type_name?: string;
}

export interface Favorite {
  cover: string;
  title: string;
  source_name: string;
  total_episodes: number;
  search_title: string;
  year: string;
  save_time?: number;
}

export interface PlayRecord {
  title: string;
  source_name: string;
  cover: string;
  index: number;
  total_episodes: number;
  play_time: number;
  total_time: number;
  save_time: number;
  year: string;
}

export interface ApiSite {
  key: string;
  api: string;
  name: string;
  detail?: string;
}

export interface ServerConfig {
  SiteName: string;
  StorageType: "localstorage" | "redis" | string;
}

// --- 服务端列表脏数据清洗（第 11 轮）---
// 此前只校验了 results/list 是不是数组，条目本身原样透传：null 条目、
// 缺 id/title、字段类型错（poster=null、year=数字、episodes 非数组）
// 会直达渲染层——搜索页 item.id.toString()、详情页 r.episodes、首页
// mapAggItem/item.title 都会 TypeError，应用无 ErrorBoundary 即白屏。
// 在 API 边界统一清洗，下游只见干净条目（与存储/缓存脏数据同款做法）。
const MAX_SEARCH_RESULTS = 1000;
const MAX_EPISODES_PER_RESULT = 2000;
const MAX_RESOURCES = 500;
const MAX_LIST_ITEMS = 1000;

const asString = (v: unknown): string =>
  typeof v === "string" ? v : typeof v === "number" && Number.isFinite(v) ? String(v) : "";

const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);

function sanitizeSearchResults(raw: unknown): SearchResult[] {
  if (!Array.isArray(raw)) return [];
  const out: SearchResult[] = [];
  // 同 source+id 去重（第 29 轮）：搜索页 FlatList key 是 `${source}:${id}`，
  // 服务端扇出重复返回同一条时重复卡片撞 key、实例串卡；只留第一条。
  const seenSourceId = new Set<string>();
  for (const item of raw) {
    if (out.length >= MAX_SEARCH_RESULTS) break;
    if (!isRecord(item)) continue;
    const title = asString(item.title).trim();
    // id 只认有限数字或非空数字串：null/""/true 经 Number() 变 0/0/1，
    // 原来会被当有效 id 放行，点进去按 id=0 查详情必失败（第 29 轮）
    const id =
      typeof item.id === "number" ? item.id
      : typeof item.id === "string" && item.id.trim() ? Number(item.id)
      : NaN;
    // 无标题或 id 不是有限数字的条目渲染/跳转都用不了，直接丢弃
    if (!title || !Number.isFinite(id)) continue;
    const sourceKey = `${asString(item.source)}\n${id}`;
    if (seenSourceId.has(sourceKey)) continue;
    seenSourceId.add(sourceKey);
    const episodes = Array.isArray(item.episodes)
      ? item.episodes
          .filter((e): e is string => typeof e === "string" && e.trim().length > 0)
          .slice(0, MAX_EPISODES_PER_RESULT)
      : [];
    out.push({
      ...(item as unknown as SearchResult),
      id,
      title,
      poster: asString(item.poster),
      episodes,
      source: asString(item.source),
      source_name: asString(item.source_name),
      year: asString(item.year),
      ...(item.class !== undefined ? { class: asString(item.class) } : {}),
      ...(item.desc !== undefined ? { desc: asString(item.desc) } : {}),
      ...(item.type_name !== undefined ? { type_name: asString(item.type_name) } : {}),
    });
  }
  return out;
}

function sanitizeResources(raw: unknown): ApiSite[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: ApiSite[] = [];
  for (const item of raw) {
    if (out.length >= MAX_RESOURCES) break;
    if (!isRecord(item)) continue;
    const key = asString(item.key).trim();
    // 无 key 的源没法搜；同 key 重复会让详情页对同一源重复扇出搜索
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({
      key,
      api: asString(item.api),
      name: asString(item.name),
      ...(item.detail !== undefined ? { detail: asString(item.detail) } : {}),
    });
  }
  return out;
}

function sanitizeAggItems(raw: unknown): AggVideoItem[] {
  if (!Array.isArray(raw)) return [];
  const out: AggVideoItem[] = [];
  // 空 vod_id/空 vod_name 丢弃、同 vod_id 只留第一条（第 29 轮）：
  // 首页 FlatList key 是 `agg:${vod_id}`，空 id/同 id 条目撞 key 串卡，
  // 无片名条目本来也会被首页去重丢掉，在边界先清掉口径一致。
  const seenIds = new Set<string>();
  for (const item of raw) {
    if (out.length >= MAX_LIST_ITEMS) break;
    if (!isRecord(item)) continue;
    const vodId = asString(item.vod_id).trim();
    const vodName = asString(item.vod_name).trim();
    if (!vodId || !vodName || seenIds.has(vodId)) continue;
    seenIds.add(vodId);
    out.push({
      ...(item as unknown as AggVideoItem),
      vod_id: vodId,
      vod_name: vodName,
      vod_pic: asString(item.vod_pic),
      ...(item.vod_year !== undefined ? { vod_year: asString(item.vod_year) } : {}),
      ...(item.vod_area !== undefined ? { vod_area: asString(item.vod_area) } : {}),
      ...(item.vod_lang !== undefined ? { vod_lang: asString(item.vod_lang) } : {}),
      ...(item.vod_class !== undefined ? { vod_class: asString(item.vod_class) } : {}),
      ...(item.vod_douban_score !== undefined
        ? { vod_douban_score: asString(item.vod_douban_score) }
        : {}),
      ...(item.vod_remarks !== undefined ? { vod_remarks: asString(item.vod_remarks) } : {}),
      ...(item.type_name !== undefined ? { type_name: asString(item.type_name) } : {}),
    });
  }
  return out;
}

function sanitizeDoubanItems(raw: unknown): DoubanItem[] {
  if (!Array.isArray(raw)) return [];
  const out: DoubanItem[] = [];
  for (const item of raw) {
    if (out.length >= MAX_LIST_ITEMS) break;
    if (!isRecord(item)) continue;
    out.push({
      title: asString(item.title),
      poster: asString(item.poster),
      ...(item.rate !== undefined ? { rate: asString(item.rate) } : {}),
    });
  }
  return out;
}

export class API {
  public baseURL: string = "";

  // 会话恢复回调（由 authStore 注册），401 时自动重登并重试一次
  private sessionRestorer: (() => Promise<boolean>) | null = null;

  // 默认请求超时（毫秒）
  private static readonly DEFAULT_TIMEOUT = 15000;

  // 搜索是扇出到多个源聚合，服务端耗时远高于普通接口，单独放宽到 60 秒，
  // 否则源多时 15 秒就超时、连续 3 次还触发熔断。只放宽搜索，不动其它接口。
  private static readonly SEARCH_TIMEOUT = 60_000;

  // API JSON 响应最大体积：接口返回均为小对象/列表，2MB 已足够（做法参照 services/m3u.ts 的体积限制）
  private static readonly MAX_JSON_BYTES = 2 * 1024 * 1024;

  // OTV-1 体超时熔断：同一类请求（breakerKey）连续 3 次体超时后，60 秒内不再发起同类请求。
  // 常量与窗口同时写在代码注释与 PR 描述中。熔断只统计体读取超时（RESPONSE_TIMEOUT），
  // 不统计取消、超大体与其它错误；一次成功读取即清零连续计数。bodyTimeoutMs 本次不调小。
  private static readonly BODY_TIMEOUT_BREAKER_THRESHOLD = 3;
  private static readonly BODY_TIMEOUT_BREAKER_WINDOW_MS = 60_000;
  private bodyTimeoutBreaker = new Map<string, { consecutive: number; blockedUntil: number }>();

  constructor(baseURL?: string) {
    if (baseURL) {
      this.baseURL = baseURL;
    }
  }

  public setBaseUrl(url: string) {
    this.baseURL = url;
  }

  // 点播配置模式（v1.7.11）：API 地址栏填的是 vod.json 这类静态配置
  // （不是 MoonTV 服务器）时为 true。此时 baseURL 留空（没有服务器可调），
  // _fetch 抛 VOD_CONFIG_NO_SERVER 而不是 API_URL_NOT_SET，让调用方
  // 能区分“只配了点播链接”与“什么都没配”，提示不同的文案。
  private vodConfigMode = false;

  public setVodConfigMode(mode: boolean) {
    this.vodConfigMode = mode;
  }

  public setSessionRestorer(restorer: (() => Promise<boolean>) | null) {
    this.sessionRestorer = restorer;
  }

  private isBodyTimeoutBreakerOpen(key: string): boolean {
    const state = this.bodyTimeoutBreaker.get(key);
    return !!state && Date.now() < state.blockedUntil;
  }

  private recordBodyTimeout(key: string): void {
    const now = Date.now();
    const prev = this.bodyTimeoutBreaker.get(key);
    let consecutive = prev?.consecutive ?? 0;
    if (prev && prev.blockedUntil !== 0 && now >= prev.blockedUntil) {
      consecutive = 0;
    }
    consecutive += 1;
    if (consecutive >= API.BODY_TIMEOUT_BREAKER_THRESHOLD) {
      this.bodyTimeoutBreaker.set(key, {
        consecutive: 0,
        blockedUntil: now + API.BODY_TIMEOUT_BREAKER_WINDOW_MS,
      });
    } else {
      this.bodyTimeoutBreaker.set(key, { consecutive, blockedUntil: prev?.blockedUntil ?? 0 });
    }
  }

  private resetBodyTimeout(key: string): void {
    this.bodyTimeoutBreaker.delete(key);
  }

  /**
   * 带体积上限的 JSON 读取：流式累加响应体，超限抛错（防超大响应占满内存），
   * 然后 JSON.parse。做法与 services/m3u.ts 的 readTextWithLimit 一致。
   * 体积一律按 UTF-8 字节算（text.length 是 UTF-16 码元数，对多字节文本
   * 会低估，中文约 3 倍）；体读取另设独立超时（默认 15s，与 _fetch 默认
   * 超时一致），因为 _fetch 的定时器在拿到响应头后即清掉，体读取阶段
   * 原本无超时保护。RN 真机上响应通常没有 body.getReader，无流分支
   * 是主路径：该分支的 text() 无法中途取消，超时时调用方立即拿到
   * 超时错误（底层 text() 继续跑完，不再无限挂起调用方）。
   *
   * OTV-1 已知限制（退守方案，本次不做 XHR 适配）：
   * (a) 无流分支（RN 真机主路径）超时后，调用方虽立即拿到 RESPONSE_TIMEOUT，
   *     但底层 text() 读取并未停止，仍在后台继续缓冲；超大体先完整缓冲再判超限。
   * (b) XHR 适配方案 deferred：没有 RN 真机可验证 XHR 适配层，擅自替换无流分支的
   *     response.text() 有破坏搜索的风险，需真机验证后另行实施；真机复现
   *     （Mock 服务端滴流大体＋超时＋取消三场景）标为待真机验收。
   * (c) 本次只做退守：保留 Content-Length early reject 与 utf8ByteLength 事后字节校验
   *     不动；不只把 bodyTimeoutMs 调小（调用方体验变差，悬空读取问题仍在）；
   *     并在调用方加连续超时熔断：同一类请求连续 3 次体超时后，60 秒内不再发起
   *     同类请求（见 BODY_TIMEOUT_BREAKER_THRESHOLD / BODY_TIMEOUT_BREAKER_WINDOW_MS）。
   *
   * OTV-2 signal：可选 signal 参数。流式分支监听 abort → reader.cancel()，取消后
   * 抛 AbortError 语义错误，与体超时（RESPONSE_TIMEOUT）严格区分。无流分支在 RN 下
   * 仍无法取消：调用方取消不会中断正在进行的 text()，该调用要么等 text() 结算，
   * 要么在体超时（默认 15 秒）内以 RESPONSE_TIMEOUT 结算——这是平台限制，不是本函数的
   * bug；已开始前就已取消的 signal 会立即抛 AbortError，不再发起读取。
   */
  private async readJsonLimited(
    response: Response,
    bodyTimeoutMs: number = API.DEFAULT_TIMEOUT,
    signal?: AbortSignal,
    breakerKey?: string,
  ): Promise<any> {
    if (breakerKey && this.isBodyTimeoutBreakerOpen(breakerKey)) {
      throw new Error(
        `BODY_TIMEOUT_BREAKER_OPEN: ${breakerKey} blocked for ${API.BODY_TIMEOUT_BREAKER_WINDOW_MS}ms after ${API.BODY_TIMEOUT_BREAKER_THRESHOLD} consecutive body timeouts`,
      );
    }
    if (signal?.aborted) {
      const err = new Error("The user aborted a request.");
      err.name = "AbortError";
      throw err;
    }
    // Early reject via Content-Length when the server provides one. The
    // no-reader fallback (response.text()) cannot stream, so its size is
    // only enforced after the body is read; this header check closes the
    // common case before any bytes are buffered. A missing or lying
    // Content-Length still falls through to the post-read byte-length check.
    // Note: this early reject only helps against honest servers.
    const declared = Number(response.headers?.get?.("content-length"));
    if (Number.isFinite(declared) && declared > API.MAX_JSON_BYTES) {
      throw new Error(`RESPONSE_TOO_LARGE: body exceeded ${API.MAX_JSON_BYTES} bytes`);
    }
    let activeReader: { cancel: () => Promise<void> } | null = null;
    const readBody = async (): Promise<string> => {
      const reader = response.body?.getReader();
      if (!reader) {
        return response.text();
      }
      activeReader = reader;
      const decoder = new TextDecoder();
      let totalBytes = 0;
      const chunks: string[] = [];
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          totalBytes += value.byteLength;
          if (totalBytes > API.MAX_JSON_BYTES) {
            await reader.cancel();
            throw new Error(`RESPONSE_TOO_LARGE: body exceeded ${API.MAX_JSON_BYTES} bytes`);
          }
          chunks.push(decoder.decode(value, { stream: true }));
        }
        chunks.push(decoder.decode());
        return chunks.join("");
      } finally {
        reader.releaseLock();
      }
    };
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    let removeAbortListener: (() => void) | undefined;
    let text: string;
    try {
      text = await Promise.race([
        readBody(),
        new Promise<string>((_, reject) => {
          timeoutId = setTimeout(() => {
            if (activeReader) {
              try {
                const p = activeReader.cancel();
                if (p && typeof (p as unknown as { catch?: unknown }).catch === "function") {
                  (p as unknown as { catch: (fn: () => void) => void }).catch(() => {});
                }
              } catch {
                // reader 已释放等，忽略
              }
            }
            const err = new Error(`RESPONSE_TIMEOUT: body read exceeded ${bodyTimeoutMs}ms`);
            err.name = "TimeoutError";
            reject(err);
          }, bodyTimeoutMs);
        }),
        ...(signal
          ? [
              new Promise<string>((_, reject) => {
                const onAbort = () => {
                  // 流式分支：取消 reader 并以 AbortError 结算。无流分支 activeReader
                  // 为 null，取消无法中断 text()，此处不拒绝，等待体读取完成或体超时结算。
                  if (activeReader) {
                    try {
                      const p = activeReader.cancel();
                      if (p && typeof (p as unknown as { catch?: unknown }).catch === "function") {
                        (p as unknown as { catch: (fn: () => void) => void }).catch(() => {});
                      }
                    } catch {
                      // reader 已释放等，忽略
                    }
                    const err = new Error("The user aborted a request.");
                    err.name = "AbortError";
                    reject(err);
                  }
                };
                removeAbortListener = () => signal.removeEventListener("abort", onAbort);
                signal.addEventListener("abort", onAbort, { once: true });
              }),
            ]
          : []),
      ]);
    } catch (error) {
      if (
        breakerKey &&
        error instanceof Error &&
        (error.message.startsWith("RESPONSE_TIMEOUT") || error.name === "TimeoutError")
      ) {
        this.recordBodyTimeout(breakerKey);
      }
      throw error;
    } finally {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
      if (removeAbortListener) removeAbortListener();
    }
    if (breakerKey) this.resetBodyTimeout(breakerKey);
    if (utf8ByteLength(text) > API.MAX_JSON_BYTES) {
      throw new Error(`RESPONSE_TOO_LARGE: body exceeded ${API.MAX_JSON_BYTES} bytes`);
    }
    // 空响应体（比如 DELETE 返回 204）直接返回 null：JSON.parse("") 会抛
    // SyntaxError，调用方会以为删除失败——实际上服务端已经删掉了
    if (!text.trim()) return null;
    return JSON.parse(text);
  }

  private async _fetch(url: string, options: RequestInit = {}, timeoutMs: number = API.DEFAULT_TIMEOUT): Promise<Response> {
    if (!this.baseURL) {
      throw new Error(this.vodConfigMode ? "VOD_CONFIG_NO_SERVER" : "API_URL_NOT_SET");
    }

    // 调用方 signal 单独持有、独立判断：它只代表"调用方主动取消"，与超时严格区分。
    // 401 等待会话恢复后、发起重试前、以及重试进行中，只要调用方已取消，
    // 一律不再发出（或立即中止）请求；只有超时导致的中止才允许换新信号重试。
    const callerSignal = options.signal;
    const callerAborted = () => !!callerSignal?.aborted;

    // 创建一个组合 controller：超时或调用方取消任一发生都会中止它。
    // 返回的 cleanup 须在退出时调用，负责清定时器与调用方监听，避免泄漏。
    const createLinkedController = () => {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
      const onCallerAbort = () => controller.abort();
      if (callerSignal) {
        if (callerSignal.aborted) {
          controller.abort();
        } else {
          callerSignal.addEventListener("abort", onCallerAbort, { once: true });
        }
      }
      const cleanup = () => {
        clearTimeout(timeoutId);
        if (callerSignal) {
          callerSignal.removeEventListener("abort", onCallerAbort);
        }
      };
      return { signal: controller.signal, cleanup };
    };

    const abortError = () => {
      const err = new Error("The user aborted a request.");
      err.name = "AbortError";
      return err;
    };

    const first = createLinkedController();

    try {
      // 框架默认会携带 cookie，无需手动设置
      const response = await fetch(`${this.baseURL}${url}`, { ...options, signal: first.signal });

      if (response.status === 401) {
        // 会话过期：自动重登后重试一次（登录接口本身除外，避免循环）
        // 只对幂等请求自动重试（GET/DELETE/HEAD）；POST/PUT 等非幂等请求不自动重试，
        // 避免"首次请求成功但响应丢失"时重试导致重复提交（如重复添加收藏）
        const method = (options.method || "GET").toUpperCase();
        const isIdempotent = method === "GET" || method === "DELETE" || method === "HEAD";
        if (this.sessionRestorer && !url.startsWith("/api/login") && isIdempotent) {
          const restored = await this.sessionRestorer();
          if (restored) {
            // 会话恢复等待期间调用方可能已取消：被取消的请求绝不重试
            if (callerAborted()) {
              throw abortError();
            }
            // 首次 signal 已中止且并非调用方取消，只能是超时：换一个新的组合
            // signal 重试（同样受超时与调用方取消联动），避免重试直接失败。
            // 注意：即使首次 signal 未中止也不能复用——它的超时计时器从首次
            // 请求开始就在走，首次请求 + 会话恢复已消耗掉大部分预算，重试
            // 复用它几乎必然立即超时；每次重试都用全新的计时器。
            const retry = createLinkedController();
            const retrySignal = retry.signal;
            const retryCleanup = retry.cleanup;
            try {
              const retryResponse = await fetch(`${this.baseURL}${url}`, { ...options, signal: retrySignal });
              if (retryResponse.status === 401) {
                throw new Error("UNAUTHORIZED");
              }
              if (!retryResponse.ok) {
                throw new Error(`HTTP error! status: ${retryResponse.status}`);
              }
              return retryResponse;
            } finally {
              retryCleanup();
            }
          }
        }
        throw new Error("UNAUTHORIZED");
      }

      if (!response.ok) {
        throw new Error(`HTTP error! status: ${response.status}`);
      }

      return response;
    } catch (error) {
      // OTV-4：区分错误来源。调用方已取消（callerSignal?.aborted）时抛 AbortError
      // 语义错误（或直接透传），绝不伪装成超时；仅超时导致的中止才转为 REQUEST_TIMEOUT。
      // REQUEST_TIMEOUT / RESPONSE_TIMEOUT 的字符串消费点：本文件（分类与重试判断）
      // 与 stores/detailStore.ts（超时友好文案）；其余调用方按通用错误处理，无需另改。
      // 测试中依赖“取消也走超时分支”的断言已同步改为 AbortError（见 api.test.ts）。
      //
      // 取消识别必须用 isCancelError，不能只判 name === "AbortError"：真机上
      // fetch 是 Expo 原生实现，取消时抛 FetchError（name 是 "Error"，message
      // 是 "fetch failed: Fetch request has been canceled"），只判 name 会漏掉，
      // 超时就被当成普通错误一路抛到详情页（1.6.7 实测 bug）。
      if (isCancelError(error)) {
        if (callerAborted()) {
          throw abortError();
        }
        throw new Error(`REQUEST_TIMEOUT: ${url}`);
      }
      throw error;
    } finally {
      first.cleanup();
    }
  }

  async login(username?: string | undefined, password?: string): Promise<{ ok: boolean }> {
    const response = await this._fetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password }),
    });

    // 注意：Set-Cookie 是 forbidden response header，RN 的 fetch 无法通过
    // headers.get() 读取（永远返回 null）。但原生网络层（OkHttp/NSURLSession）
    // 会自动管理 cookie jar，后续请求会自动携带 cookie。
    // 这里只存一个登录标记位，供 authStore.checkLoginStatus 判断用。
    const result = await this.readJsonLimited(response, API.DEFAULT_TIMEOUT, undefined, "login");
    if (result && result.ok) {
      try {
        await AsyncStorage.setItem("authCookies", "1");
      } catch {
        // 登录标记写失败不推翻已成功的登录：服务端已登录、cookie 已入 jar，
        // 这里只存一个标记位；写失败时下次冷启动会重新登录，不应误报
        // “登录失败”（与 logout 的同款写操作一致，那里已有 try/catch）。
      }
    }

    return result;
  }

  async logout(): Promise<{ ok: boolean }> {
    try {
      const response = await this._fetch("/api/logout", {
        method: "POST",
      });
      return this.readJsonLimited(response, API.DEFAULT_TIMEOUT, undefined, "logout");
    } finally {
      // 本地登录标记必须无条件清除：远程登出失败（离线/超时）也不能留下，
      // 否则下次冷启动会拿着旧标记直接当已登录，等于没有退出
      try {
        await AsyncStorage.setItem("authCookies", '');
      } catch {
        // 标记清除失败不阻断退出流程
      }
    }
  }

  async getServerConfig(): Promise<ServerConfig> {
    const response = await this._fetch("/api/server-config");
    return this.readJsonLimited(response, API.DEFAULT_TIMEOUT, undefined, "server-config");
  }

  async getFavorites(key?: string): Promise<Record<string, Favorite> | Favorite | null> {
    const url = key ? `/api/favorites?key=${encodeURIComponent(key)}` : "/api/favorites";
    const response = await this._fetch(url);
    return this.readJsonLimited(response, API.DEFAULT_TIMEOUT, undefined, "favorites");
  }

  async addFavorite(key: string, favorite: Omit<Favorite, "save_time">): Promise<{ success: boolean }> {
    const response = await this._fetch("/api/favorites", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key, favorite }),
    });
    return this.readJsonLimited(response, API.DEFAULT_TIMEOUT, undefined, "favorites");
  }

  async deleteFavorite(key?: string): Promise<{ success: boolean }> {
    const url = key ? `/api/favorites?key=${encodeURIComponent(key)}` : "/api/favorites";
    const response = await this._fetch(url, { method: "DELETE" });
    return this.readJsonLimited(response, API.DEFAULT_TIMEOUT, undefined, "favorites");
  }

  async getPlayRecords(): Promise<Record<string, PlayRecord>> {
    const response = await this._fetch("/api/playrecords");
    return this.readJsonLimited(response, API.DEFAULT_TIMEOUT, undefined, "playrecords");
  }

  async savePlayRecord(key: string, record: Omit<PlayRecord, "save_time">): Promise<{ success: boolean }> {
    const response = await this._fetch("/api/playrecords", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key, record }),
    });
    return this.readJsonLimited(response, API.DEFAULT_TIMEOUT, undefined, "playrecords");
  }

  async deletePlayRecord(key?: string): Promise<{ success: boolean }> {
    const url = key ? `/api/playrecords?key=${encodeURIComponent(key)}` : "/api/playrecords";
    const response = await this._fetch(url, { method: "DELETE" });
    return this.readJsonLimited(response, API.DEFAULT_TIMEOUT, undefined, "playrecords");
  }

  async getSearchHistory(): Promise<string[]> {
    const response = await this._fetch("/api/searchhistory");
    return this.readJsonLimited(response, API.DEFAULT_TIMEOUT, undefined, "searchhistory");
  }

  async addSearchHistory(keyword: string): Promise<string[]> {
    const response = await this._fetch("/api/searchhistory", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ keyword }),
    });
    return this.readJsonLimited(response, API.DEFAULT_TIMEOUT, undefined, "searchhistory");
  }

  async deleteSearchHistory(keyword?: string): Promise<{ success: boolean }> {
    const url = keyword ? `/api/searchhistory?keyword=${encodeURIComponent(keyword)}` : "/api/searchhistory";
    const response = await this._fetch(url, { method: "DELETE" });
    return this.readJsonLimited(response, API.DEFAULT_TIMEOUT, undefined, "searchhistory");
  }

  /**
   * 图片加载地址：返回 expo-image 可直接用的 source（含必要的请求头）。
   *
   * 豆瓣图床（img*.doubanio.com）有防盗链：不带 Referer 直接请求会被 418
   * 拒绝（curl 实测：无 Referer → 418，有 `Referer: https://movie.douban.com/`
   * → 200）。因此豆瓣图直连 + 带豆瓣 Referer，不再走 MoonTV 的
   * /api/image-proxy——后者依赖用户服务端实现，且 expo-image 的原生图片
   * 加载不一定携带登录态，失败就整片空白。其它图床（CMS 海报等）本身
   * 允许直连，原样返回，不加请求头。
   * images.weserv.nl 也测过：对 doubanio 同样返回 404，不可用。
   */
  getImageSource(imageUrl: string): { uri: string; headers?: Record<string, string> } {
    if (!imageUrl || typeof imageUrl !== "string" || !imageUrl.trim()) {
      return { uri: "" };
    }
    // 按 URL 记忆结果：原来每次卡片重渲染都 new URL() 解析一遍 + 新建
    // source 对象，纯浪费。海报 URL 总量不大，500 条上限防无界增长。
    const cached = imageSourceCache.get(imageUrl);
    if (cached) return cached;
    let result: { uri: string; headers?: Record<string, string> };
    let hostname = "";
    try {
      hostname = new URL(imageUrl).hostname.toLowerCase();
    } catch {
      result = { uri: imageUrl };
      // 无效 URL 分支原来绕过容量上限直接 set，脏海报地址多时缓存无界增长
      if (imageSourceCache.size >= IMAGE_SOURCE_CACHE_MAX) {
        const oldest = imageSourceCache.keys().next().value;
        if (oldest !== undefined) imageSourceCache.delete(oldest);
      }
      imageSourceCache.set(imageUrl, result);
      return result;
    }
    if (hostname.endsWith(".doubanio.com")) {
      result = { uri: imageUrl, headers: { Referer: "https://movie.douban.com/" } };
    } else {
      result = { uri: imageUrl };
    }
    // 只淘汰最旧一条，不整表清空（清空调会让全部海报下次重解析）
    if (imageSourceCache.size >= IMAGE_SOURCE_CACHE_MAX) {
      const oldest = imageSourceCache.keys().next().value;
      if (oldest !== undefined) imageSourceCache.delete(oldest);
    }
    imageSourceCache.set(imageUrl, result);
    return result;
  }

  async getDoubanData(
    type: "movie" | "tv",
    tag: string,
    pageSize: number = 16,
    pageStart: number = 0,
    signal?: AbortSignal
  ): Promise<DoubanResponse> {
    const url = `/api/douban?type=${type}&tag=${encodeURIComponent(tag)}&pageSize=${pageSize}&pageStart=${pageStart}`;
    const response = await this._fetch(url, { signal });
    const data = await this.readJsonLimited(response, API.DEFAULT_TIMEOUT, signal, "douban");
    // list 条目清洗（null/类型错不透传到首页 map）；list 非数组时原样
    // 保留，homeStore 的 DOUBAN_INVALID_RESPONSE 校验语义不变
    if (data && Array.isArray(data.list)) {
      data.list = sanitizeDoubanItems(data.list);
    }
    return data;
  }

  /**
   * CMS 分类：直连 agg，禁止走 _fetch（_fetch 会拼 MoonTV baseURL 并做 401 重登，
   * agg 不需要登录、不在同一个 origin）。超时 15 秒、响应体 2MB 上限与豆瓣一致，
   * 由全局 fetch 的 AbortController 与 readJsonLimited 共同保证。
   * pg 为 1-based，与豆瓣 pageStart 的 offset 语义不同，调用方不得混用。
   *
   * 2026-11-01 TV 连接修复：晚高峰 TV→Cloudflare 链路间歇抖动（实测同一 URL
   * 延迟 1s~15s+ 随机波动、偶发完全无响应），单次 15s 超时一次失败即报
   * 「无法连接服务器」。增加重试：超时/网络错误/5xx 自动重试至多 2 次
   * （退避 1s），实测链路单次成功率约 80%，3 次尝试后失败率 <1%。
   * 仅 GET 幂等请求，重试安全；4xx 属请求自身问题，不重试直接抛错。
   */
  async getAggCategory(
    t: 1 | 2 | 3 | 4,
    pg: number,
    // 筛选全部走服务端（2026-11-17 agg 实测）：area/year/lang/order 服务端可靠
    // 支持；cate/score 服务端处理不可靠，不作为筛选选项提供、不拼进 URL，
    // 也不做客户端过滤——服务端有的就筛，没有就算了。
    // 未选的项不拼参数，与无筛选行为一致。
    // 与版本接口无关：本方法只请求 ac=videolist，不碰 oriontv-version。
    filters?: Partial<AggFilters>,
    // 调用方取消信号：切分类/切筛选后旧请求的结果会被 store 的 isStale 丢弃，
    // 没必要继续重试（最多 3 次 × 15 秒 + 退避），直接中止省流量与时间。
    signal?: AbortSignal,
  ): Promise<NormalizedAggCategoryResponse> {
    const parts = [`ac=videolist`, `t=${t}`, `pg=${pg}`];
    // 只发服务端可靠的四个参数（AggFilters 只有这四项）。
    (["area", "year", "lang", "order"] as const).forEach((key) => {
      const value = filters?.[key];
      if (value) parts.push(`${key}=${encodeURIComponent(value)}`);
    });
    const query = parts.join("&");
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (signal?.aborted) {
        const err = new Error("The user aborted a request.");
        err.name = "AbortError";
        throw err;
      }
      if (attempt > 0) {
        // 退避等待期间调用方也可能取消：被取消的请求绝不重试
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 1000);
          if (signal) {
            signal.addEventListener("abort", () => { clearTimeout(timer); resolve(undefined); }, { once: true });
          }
        });
        if (signal?.aborted) {
          const err = new Error("The user aborted a request.");
          err.name = "AbortError";
          throw err;
        }
      }
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), API.DEFAULT_TIMEOUT);
      // 调用方取消 → 中止本次尝试（fetch 与 readJsonLimited 都监听它）
      const onCallerAbort = () => controller.abort();
      if (signal) signal.addEventListener("abort", onCallerAbort, { once: true });
      try {
        const response = await fetch(`${AGG_ATTEMPT_BASE_URLS[attempt]}?${query}`, {
          signal: controller.signal,
        });
        if (!response.ok) {
          const err = new Error(`HTTP error! status: ${response.status}`) as Error & { httpStatus: number };
          err.httpStatus = response.status;
          if (response.status >= 500 && attempt < 2) {
            // 5xx 可能是边缘节点瞬时故障，值得重试
            lastError = err;
            continue;
          }
          throw err;
        }
        const data: NormalizedAggCategoryResponse = await this.readJsonLimited(
          response,
          API.DEFAULT_TIMEOUT,
          // 只传调用方信号：本次尝试的 controller 信号带 15 秒 fetch 超时，
          // 传它会把 fetch 计时器与体读取计时器混成一个（fetch 慢了体读取
          // 就没时间了）；调用方取消仍需传到体读取里。
          signal,
          "agg",
        );
        if (!data || data.code !== 1 || !Array.isArray(data.list)) {
          throw new Error("AGG_INVALID_RESPONSE");
        }
        // list 条目清洗：null/非对象丢弃、字段归一化为字符串，
        // 首页 mapAggItem 不再对脏条目 TypeError
        data.list = sanitizeAggItems(data.list);
        // filters 线上是按分类 id 分组的对象，不是数组：这里归一化，
        // 下游 filterServerReliableGroups 才能安全 .filter。
        if (data.filters !== undefined) {
          data.filters = normalizeAggFilterGroups(data.filters, t);
        }
        return data;
      } catch (e) {
        // 调用方取消绝不重试：只看调用方 signal——本次尝试的 controller
        // 超时 abort 也产生 AbortError，但那是链路超时，要走下面的重试。
        // 旧代码用 isCancelError 判，两者混在一起，fetch 超时永远不重试，
        // 注释里“超时自动重试至多 2 次”成了死代码。
        if (signal?.aborted) throw e;
        // 确定性错误不原样重试同一地址：结构异常 / JSON 损坏说明该
        // 入口已坏（2026-12-28 vod 子域名断开即此类），第一次失败
        // 切备源再试，备源也给确定性错误才抛。
        if (e instanceof Error && e.message === "AGG_INVALID_RESPONSE" && attempt > 0) throw e;
        if (e instanceof SyntaxError && attempt > 0) throw e;
        // 超时(AbortError)/网络失败(TypeError)/读取异常：链路性质错误，重试
        lastError = e;
        // 熔断已开时别重试：重试还是在 readJsonLimited 里立即抛出来，
        // 只会白白多发两次请求、多等两秒
        if (e instanceof Error && e.message.startsWith("BODY_TIMEOUT_BREAKER_OPEN")) throw e;
        // 4xx 第一次先切备源（主入口路由坏了也会回 404），备源仍 4xx 才抛
        const httpStatus = (e as { httpStatus?: number } | null)?.httpStatus;
        if (httpStatus !== undefined && httpStatus >= 400 && httpStatus < 500 && attempt > 0) throw e;
        if (attempt < 2) continue;
        throw e;
      } finally {
        clearTimeout(timeoutId);
        if (signal) signal.removeEventListener("abort", onCallerAbort);
      }
    }
    throw lastError ?? new Error("AGG_REQUEST_FAILED");
  }

  async searchVideos(query: string, signal?: AbortSignal): Promise<{ results: SearchResult[] }> {
    const url = `/api/search?q=${encodeURIComponent(query)}`;
    const response = await this._fetch(url, { signal }, API.SEARCH_TIMEOUT);
    const data = await this.readJsonLimited(response, API.SEARCH_TIMEOUT, signal, "search");
    // 服务端异常时可能返回不含 results 的对象：调用方直接 .length 会抛 TypeError，
    // 只能看到一条无意义的错误；缺字段就当空结果（与 searchVideo 第 44 轮同处修法）
    return { results: sanitizeSearchResults(data?.results) };
  }

  async searchVideo(query: string, resourceId: string, signal?: AbortSignal): Promise<{ results: SearchResult[] }> {
    const url = `/api/search/one?q=${encodeURIComponent(query)}&resourceId=${encodeURIComponent(resourceId)}`;
    const response = await this._fetch(url, { signal });
    // 空响应体时 readJsonLimited 返回 null：直接解构会抛 TypeError，
    // 先取 data 再判空（与 searchVideos 同处修法）。
    const data = await this.readJsonLimited(response, API.DEFAULT_TIMEOUT, signal, "search");
    // 服务端异常时可能返回不含 results 的对象：直接 .filter 会抛 TypeError，
    // 调用方只能看到一条无意义的错误；缺字段就当空结果。条目本身同样
    // 清洗（null 条目原来在下面 item.title 处抛 TypeError）
    const list = sanitizeSearchResults(data?.results);
    // 模糊匹配：归一化后比较（去空格、转小写），避免标题多一个符号就丢结果
    const normalize = (s: string) => s.toLowerCase().replace(/\s+/g, "");
    const normalizedQuery = normalize(query);
    return {
      results: list.filter((item) => normalize(item.title).includes(normalizedQuery)),
    };
  }

  /**
   * 资源列表：详情页标准搜索的第一步。晚高峰 TV→服务器链路抖动时单次
   * 15 秒超时即失败，详情页直接报“获取视频源失败”（1.6.7 实测）。与
   * getAggCategory 同理：超时重试一次（退避 1 秒），两次都超时才抛错；
   * 调用方取消（AbortError / signal 已中止）绝不重试。
   */
  async getResources(signal?: AbortSignal): Promise<ApiSite[]> {
    const url = `/api/search/resources`;
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) {
        // 退避等待期间调用方也可能取消：被取消的请求绝不重试
        if (signal?.aborted) {
          const err = new Error("The user aborted a request.");
          err.name = "AbortError";
          throw err;
        }
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      try {
        const response = await this._fetch(url, { signal });
        // 空响应体时 readJsonLimited 返回 null：调用方直接 .length 会抛
        // TypeError，缺数据时当空列表（与 searchVideos 同处修法）。
        // 非数组/脏条目/同 key 重复都在边界清洗，详情页扇出搜索只见干净源列表
        return sanitizeResources(
          await this.readJsonLimited(response, API.DEFAULT_TIMEOUT, signal, "resources"),
        );
      } catch (e) {
        lastError = e;
        // 调用方取消不重试；只有超时（连接超时 REQUEST_TIMEOUT / 体读取超时
        // RESPONSE_TIMEOUT）才值得重试一次，其它错误直接抛。
        if (isCancelError(e)) throw e;
        const isTimeout =
          e instanceof Error &&
          (e.message.startsWith("REQUEST_TIMEOUT") || e.message.startsWith("RESPONSE_TIMEOUT"));
        if (isTimeout && attempt < 1) continue;
        throw e;
      }
    }
    throw lastError ?? new Error("GET_RESOURCES_FAILED");
  }

  async getVideoDetail(source: string, id: string, signal?: AbortSignal): Promise<VideoDetail> {
    const url = `/api/detail?source=${encodeURIComponent(source)}&id=${encodeURIComponent(id)}`;
    const response = await this._fetch(url, { signal });
    return this.readJsonLimited(response, API.DEFAULT_TIMEOUT, signal, "detail");
  }
}

// 默认实例
export let api = new API();
