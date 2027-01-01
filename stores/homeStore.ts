import { create } from "zustand";
import { api, SearchResult, PlayRecord } from "@/services/api";
import type { AggVideoItem, AggFilters, ReliableAggFilterGroup } from "@/services/api";
import { EMPTY_AGG_FILTERS, filterServerReliableGroups } from "@/utils/categoryFilters";
import { PlayRecordManager, parseRecordKey } from "@/services/storage";
import { storageConfig } from "@/services/storageConfig";
import useAuthStore from "./authStore";
import { useSettingsStore } from "./settingsStore";
import { Logger } from "@/utils/Logger";

const logger = Logger.withTag('HomeStore');

// 上次刷新时的播放记录指纹：条数 + 最新 save_time。记录通常根本没变，
// 原来每次回首页都全量重读、重解析、重排序并重设 store、重渲染网格。
// 指纹未变且当前不在“最近播放”分类时，跳过末尾的 fetchInitialData。
// 指纹是可靠的变化检测：新增/重播都会推高最新 save_time，删任何一条
// 都会改条数或最新 save_time。
let lastPlayRecordsFingerprint: string | null = null;
// 上次刷新时的播放记录条数：进度保存只推高 save_time、不改条数，
// 不影响非 record 分类的首页网格；只有条数变了（增删记录）才可能
// 影响“最近播放”分类的出现/消失，才需要重载首页。
let lastPlayRecordsCount: number | null = null;

// 当前屏幕上显示的数据对应的缓存键（见 getCacheKey）：同内容重载
// （滚动中被 focus/指纹等误触发）时不清空列表、不置 loading，后台拉新
// 数据直接换上，滚动位置不丢。切分类/切筛选时键变了，走正常清空加载。
let lastDisplayedKey: string | null = null;
// 后台刷新进行中（同内容重载）：此时 loadMoreData 失败不写 error，
// 旧列表继续显示，不弹错遮住已加载的内容。
let isBackgroundRefresh = false;

const playRecordsFingerprint = (records: Record<string, PlayRecord>): string => {
  const keys = Object.keys(records);
  let latestSaveTime = 0;
  for (const key of keys) {
    const t = records[key]?.save_time;
    if (typeof t === "number" && t > latestSaveTime) latestSaveTime = t;
  }
  return `${keys.length}:${latestSaveTime}`;
};

export type RowItem = (SearchResult | PlayRecord) & {
  id: string;
  source: string;
  title: string;
  poster: string;
  progress?: number;
  play_time?: number;
  lastPlayed?: number;
  episodeIndex?: number;
  sourceName?: string;
  totalEpisodes?: number;
  year?: string;
  // CMS 项的 vod_area（如 "中国大陆"、"香港"）；豆瓣项与最近播放没有该字段。
  area?: string;
  rate?: string;
};

export interface Category {
  title: string;
  type?: "movie" | "tv" | "record";
  tag?: string;
  tags?: string[];
  // 仅 CMS 分类用；不填 = 豆瓣模式（现有行为不变）。
  // cmsType 与 tag/tags 互斥：进入 CMS 分类时 tag 不再生效。
  cmsType?: 1 | 2 | 3 | 4; // agg 的 t：1 电影、2 电视剧、3 动漫、4 综艺
}

const initialCategories: Category[] = [
  { title: "最近播放", type: "record" },
  { title: "热门剧集", type: "tv", tag: "热门" },
  { title: "电视剧", type: "tv", tags: ["国产剧", "美剧", "英剧", "韩剧", "日剧", "港剧", "日本动画", "动画"], cmsType: 2 },
  {
    title: "电影",
    type: "movie",
    tags: [
      "热门",
      "最新",
      "经典",
      "豆瓣高分",
      "冷门佳片",
      "华语",
      "欧美",
      "韩国",
      "日本",
      "动作",
      "喜剧",
      "爱情",
      "科幻",
      "悬疑",
      "恐怖",
    ],
    cmsType: 1,
  },
  { title: "动漫", type: "tv", cmsType: 3 },
  { title: "综艺", type: "tv", cmsType: 4 },
  { title: "豆瓣 Top250", type: "movie", tag: "top250" },
];

// CMS 回落用的豆瓣 tag：agg 失败或首屏空列表时用它回落豆瓣，不写 CMS 缓存。
// 电影/电视剧的回落 tag 与其 tags[0] 一致，动漫/综艺在 CMS 化后已无 tags/tag，
// 故用这张固定映射表，不得再从 tags 里猜。
const getCmsFallbackTag = (category: Category): string => {
  switch (category.title) {
    case "电影":
      return "热门";
    case "电视剧":
      return "国产剧";
    case "动漫":
      return "日本动画";
    case "综艺":
      return "综艺";
    default:
      return category.tags?.[0] || category.tag || "热门";
  }
};

// agg 项 -> RowItem（在 homeStore 做映射，不在 api.ts 混入 UI 类型）。
// source 保留 "agg"：VideoCard 点进详情时走 title 搜索，
// detailStore 已实测：preferredSource 失败/回 0 时会自动回落全量标题搜索，
// 因此本次不动 detailStore。若未来 detailStore 改掉回落，再改用 source 置空。
const mapAggItem = (item: AggVideoItem): RowItem => {
  return {
    id: item.vod_id,
    source: "agg",
    title: item.vod_name,
    poster: item.vod_pic || "",
    year: item.vod_year || "",
    // vod_area 一并保留：地区筛选虽走服务端参数，卡片数据仍应带全字段，
    // 详情展示可直接用，不必再改映射。
    area: item.vod_area || "",
    rate: item.vod_douban_score && item.vod_douban_score !== "0.0" ? item.vod_douban_score : "",
    sourceName: item.type_name || "",
  } as unknown as RowItem;
};

/**
 * 按片名去重（第 10 轮）：agg 按请求页码轮换上游站，同一部影片可能
 * 在同一页/不同页由不同站返回（vod_id 前缀不同、片名相同）；豆瓣
 * 分页换页也可能与上一页重叠。首页 FlatList 的 keyExtractor 用片名，
 * 重复片名会撞 key 并出重复卡片。首屏与翻页追加统一走这里（原来
 * 只有追加去重，首屏同页重复漏了）。无片名的条目直接丢弃（与追加
 * 分支旧行为一致）。existing 为屏上已有条目，首屏传空。
 */
const dedupeRowItemsByTitle = (items: RowItem[], existing: RowItem[] = []): RowItem[] => {
  const seen = new Set<string>();
  for (const it of existing) {
    const k = String(it.title || "").trim().toLowerCase();
    if (k) seen.add(k);
  }
  return items.filter((it) => {
    const k = String(it.title || "").trim().toLowerCase();
    if (!k || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
};

// 添加缓存项接口
interface CacheItem {
  data: RowItem[];
  timestamp: number;
  type: 'movie' | 'tv' | 'record';
  hasMore: boolean;
  // 豆瓣偏移（服务端 offset）：缓存命中恢复时用。data 是去重后的条目，
  // 条数不等于已消费的原始偏移；不存这个值，命中后翻页会重发已消费
  // 的窗口。缓存被截断时记缓存条数，命中后重取重叠窗口靠去重补回。
  pageStart?: number;
  // 仅 CMS 分支用：翻页时从缓存页数继续，不得把缓存的 40 条当成“已加载全部”。
  pagecount?: number;
  aggPage?: number;
  // 仅 CMS 分支用：服务端下发的筛选选项组（agg filters 字段原样存入），
  // 缓存命中时一并恢复，筛选面板才有选项可渲染。
  filterGroups?: ReliableAggFilterGroup[];
}

const CACHE_EXPIRE_TIME = 5 * 60 * 1000; // 5分钟过期
const MAX_CACHE_SIZE = 10; // 最大缓存容量
const MAX_ITEMS_PER_CACHE = 40; // 每个缓存最大条目数

const getCacheKey = (category: Category, filters?: AggFilters, serverKey?: string) => {
  if (category.cmsType) {
    // CMS 缓存键必须含全部筛选值：否则切筛选后命中无筛选的旧缓存，
    // 列表还是没筛过的数据。CMS 走固定 agg 地址，与用户服务器无关，
    // 键里不带服务器，换 MoonTV 服务器不白白失效 CMS 缓存。
    const f = filters || EMPTY_AGG_FILTERS;
    return `cms-${category.cmsType}-${category.title}-a=${f.area}|y=${f.year}|l=${f.lang}|o=${f.order}`;
  }
  // 豆瓣分类走用户 MoonTV 服务器的 /api/douban：键必须带服务器地址，
  // 否则换服务器后 5 分钟内命中旧服务器缓存，显示旧数据、点详情又按
  // 新服务器搜，对不上（第 15 轮，与第 14 轮搜索缓存同类问题）。
  // serverKey 由调用方在发起加载时定格，加载途中换服务器结果仍记在
  // 旧服务器名下；不传时取当前地址（查缓存/切分类路径）。
  const server = serverKey ?? api.baseURL ?? "";
  return `${server}|${category.type || 'unknown'}-${category.title}-${category.tag || ''}`;
};

// 把 4 组筛选值拼成一个比对键（供 isStale / activeLoad 判断用）。
const filtersKey = (f: AggFilters) =>
  [f.area, f.year, f.lang, f.order].join("|");

const isValidCache = (cacheItem: CacheItem) => {
  return Date.now() - cacheItem.timestamp < CACHE_EXPIRE_TIME;
};

interface HomeState {
  categories: Category[];
  selectedCategory: Category;
  contentData: RowItem[];
  loading: boolean;
  loadingMore: boolean;
  pageStart: number;
  // agg 分页专用：1-based 页码，首屏未加载为 0；不得复用豆瓣的 pageStart（offset 语义）。
  aggPage: number;
  hasMore: boolean;
  error: string | null;
  // 原始错误值（如 AGG_INVALID_RESPONSE / Network request failed /
  // RESPONSE_TIMEOUT: ... / BODY_TIMEOUT_BREAKER_OPEN: agg ...）：
  // error 是给用户看的友好文案，原始值只用来定位问题，错误屏上
  // 单独一行显示。v1.7.6 只显示友好文案，agg 到底是哪一环失败
  // （响应结构错 / JSON 坏 / 超时 / 网络异常）从界面上看不出来，
  // 平板重测两轮都卡在这里。
  errorDetail: string | null;
  // CMS 筛选（agg 下发的 4 组：地区/年代/语言/排序）："" = 全部；
  // 只在 CMS 分类下生效。
  aggFilters: AggFilters;
  // 服务端下发的筛选选项组（agg filters 字段中服务端可靠的 4 组，
  // cate/score 组已滤掉，供筛选面板渲染）。
  aggFilterGroups: ReliableAggFilterGroup[];
  // 筛选面板是否展开：纯 UI 状态，默认 false（收起），与筛选值、缓存、分页无关；
  // 切分类时重置为 false，选筛选不自动收起。
  filtersVisible: boolean;
  // 当前列表是否来自 CMS：CMS 成功加载后 true，回落豆瓣/切分类时 false。
  // 筛选面板只在 true 时渲染（豆瓣数据无筛选字段，不假装能筛）。
  cmsFilterAvailable: boolean;
  // keepFilterRow：筛选触发的重载传 true——加载期间不把筛选行卸掉，
  // 否则电视上焦点会被抢走，重载完焦点又被 hasTVPreferredFocus 拉回“全部”，
  // 用户再按 OK 会点到“全部”把刚选的筛选撤掉，看起来像“筛了没用”。
  fetchInitialData: (options?: { keepFilterRow?: boolean }) => Promise<void>;
  // 错误屏“重试”的唯一入口：硬重载，不走 fetchInitialData 的缓存命中
  // 与同内容后台刷新两条提前返回。错误屏上重试时列表一定是空的，
  // 任何提前返回都等于“点了没反应”——v1.7.6 平板重测第 2 轮
  // （2026-11-18 13:24–13:29）点重试两次、12 秒内零流量，
  // 原因未在代码层定位；本方法把重试做成确定性的：清掉在途请求、
  // 复位分页、一定走到 loadMoreData 发新请求。
  retryLoad: () => Promise<void>;
  loadMoreData: () => Promise<void>;
  selectCategory: (category: Category) => void;
  // 切筛选：值没变或不在 CMS 分类下不做事；否则记下新值并重拉首屏。
  setAggFilter: (key: keyof AggFilters, value: string) => void;
  clearAggFilters: () => void;
  toggleFilters: () => void;
  setFiltersVisible: (visible: boolean) => void;
  refreshPlayRecords: () => Promise<void>;
  clearError: () => void;
}

// 内存缓存，应用生命周期内有效
const dataCache = new Map<string, CacheItem>();

// 正在进行的 loadMoreData 属于哪个分类：切分类时旧请求可能还在飞，
// 新分类的加载不能被旧请求的 loadingMore 挡住（旧请求写结果时会被分类校验拦下）。
let activeLoadCategory: Category | null = null;
// 本次加载的取消控制器：新加载开始时中止上一次（切分类/切筛选后旧请求
// 的结果会被 isStale 丢弃，没必要继续重试到 3 次 × 15 秒）。
let activeLoadController: AbortController | null = null;

// 正在进行的 loadMoreData 属于哪组筛选：切筛选时旧请求可能还在飞，
// 新筛选的加载不能被旧请求的 loadingMore 挡住（与分类同理）。
// 用 4 组筛选值拼成的键比对（见 filtersKey）。
let activeLoadFiltersKey: string = "";

const useHomeStore = create<HomeState>((set, get) => ({
  categories: initialCategories,
  selectedCategory: initialCategories[0],
  contentData: [],
  loading: true,
  loadingMore: false,
  pageStart: 0,
  aggPage: 0,
  hasMore: true,
  error: null,
  errorDetail: null,
  aggFilters: { ...EMPTY_AGG_FILTERS },
  aggFilterGroups: [],
  filtersVisible: false,
  cmsFilterAvailable: false,

  // 错误屏“重试”的硬重载：不经过 fetchInitialData。fetchInitialData
  // 有两条提前返回（缓存命中、同内容后台刷新），错误屏上重试时
  // 列表是空的，正常走不到那两条——但 v1.7.6 平板重测第 2 轮点重试
  // 两次、12 秒内零流量，说明重试链路上存在未定位的提前返回或
  // 取消；重试必须做成确定性的，这里直接清错、复位、中止在途
  // 请求、发新请求，不给任何提前返回留口子。
  retryLoad: async () => {
    // 先中止在途请求：旧请求的 finally 按控制器身份守卫，activeLoadController
    // 已被下面置空，旧请求什么都不清，不会干扰新加载的标记与 loading。
    activeLoadController?.abort();
    activeLoadController = null;
    activeLoadCategory = null;
    activeLoadFiltersKey = "";
    // 屏上旧数据作废：不设这个，loadMoreData 首屏分支的后台刷新守卫
    // 会把失败当成“旧列表还在”而不写 error。
    lastDisplayedKey = null;
    set({
      loading: true,
      loadingMore: false,
      contentData: [],
      pageStart: 0,
      aggPage: 0,
      hasMore: true,
      error: null,
      errorDetail: null,
      cmsFilterAvailable: false,
      aggFilterGroups: [],
    });
    await get().loadMoreData();
  },

  fetchInitialData: async (options?: { keepFilterRow?: boolean }) => {
    const { apiBaseUrl } = useSettingsStore.getState();
    const { selectedCategory, aggFilters } = get();
    // 登录检查只对最近播放串行等（loadMoreData 的 record 分支要读 isLoggedIn）；
    // CMS/豆瓣内容不依赖登录态，串行等会让服务器不可达时的 3×15 秒重试
    // 拖住全部内容加载，改为后台跑（authStore 内有失败缓存与去重）。
    if (selectedCategory.type === 'record') {
      await useAuthStore.getState().checkLoginStatus(apiBaseUrl);
    } else {
      void useAuthStore.getState().checkLoginStatus(apiBaseUrl);
    }

    const cacheKey = getCacheKey(selectedCategory, aggFilters);

    // 最近播放不缓存，始终实时获取
    if (selectedCategory.type === 'record') {
      set({ loading: true, contentData: [], pageStart: 0, aggPage: 0, hasMore: true, error: null, errorDetail: null, cmsFilterAvailable: false });
      await get().loadMoreData();
      return;
    }

    // 检查缓存
    if (dataCache.has(cacheKey) && isValidCache(dataCache.get(cacheKey)!)) {
      const cachedData = dataCache.get(cacheKey)!;
      // 真 LRU：命中时把条目移到末尾（Map 按插入序，淘汰时删第一个）。
      // 原来只按插入序淘汰，常用分类可能被不常用的挤掉。
      dataCache.delete(cacheKey);
      dataCache.set(cacheKey, cachedData);
      set({
        loading: false,
        contentData: cachedData.data,
        pageStart: cachedData.pageStart ?? cachedData.data.length,
        aggPage: selectedCategory.cmsType ? (cachedData.aggPage ?? 1) : 0,
        hasMore: cachedData.hasMore,
        error: null,
        errorDetail: null,
        // CMS 缓存只由 CMS 成功分支写入，命中即说明数据来自 CMS。
        cmsFilterAvailable: !!selectedCategory.cmsType,
        // 筛选选项组随缓存一并恢复（只保留服务端可靠的 4 组），
        // 面板才有选项可渲染。
        aggFilterGroups: filterServerReliableGroups(cachedData.filterGroups ?? []),
      });
      lastDisplayedKey = cacheKey;
      return;
    }

    // 同内容刷新：当前屏上已是这一分类+筛选的数据，滚动中被 focus/指纹
    // 等误触发 fetchInitialData 时，不要清空列表、不要置 loading——否则
    // 首页 FlatList 被卸掉重挂，滚动直接回顶、还闪一下空白。后台重拉首屏，
    // 新数据到了直接换上（loadMoreData 首屏分支），列表不闪、位置不丢。
    // 切分类/切筛选时键已变，走下面正常清空加载。缓存命中已在上面提前返回，
    // 走到这里是缓存过期/未命中，仍要拉新数据，但不能闪白回顶。
    if (lastDisplayedKey === cacheKey && get().contentData.length > 0) {
      set({ pageStart: 0, aggPage: 0, hasMore: true, error: null, errorDetail: null });
      isBackgroundRefresh = true;
      try {
        await get().loadMoreData();
      } finally {
        isBackgroundRefresh = false;
      }
      return;
    }

    // 筛选触发的重载不卸筛选行：行还在，焦点就还留在刚点的选项上；
    // 切分类/首次加载时保持原来的 false（行要等 CMS 成功后才出现）。
    set({
      loading: true,
      contentData: [],
      pageStart: 0,
      aggPage: 0,
      hasMore: true,
      error: null,
      errorDetail: null,
      cmsFilterAvailable: options?.keepFilterRow ? get().cmsFilterAvailable : false,
      aggFilterGroups: options?.keepFilterRow ? get().aggFilterGroups : [],
    });
    lastDisplayedKey = null;
    await get().loadMoreData();
  },

  loadMoreData: async () => {
    const { selectedCategory, pageStart, aggPage, loadingMore, hasMore, aggFilters } = get();
    if (!hasMore) return;
    // 同一分类的重复加载才挡；切分类后旧请求还在飞时，新分类的加载要放行，
    // 旧请求写结果时会被下面的分类校验拦下，不会写错数据
    if (loadingMore && activeLoadCategory === selectedCategory && activeLoadFiltersKey === filtersKey(aggFilters)) return;
    // 本次加载归属的分类：每次 await 之后校验，分类变了就丢弃结果，不再写 store
    const loadCategory = selectedCategory;
    // 本次加载归属的筛选值：每次 await 之后连同分类一起校验，
    // 筛选变了就丢弃结果，不再写 store（与切分类同理）。
    const loadFilters = aggFilters;
    // 本次加载归属的服务器：豆瓣/最近播放数据来自用户服务器，加载途中
    // 换了服务器，旧结果写上屏就是串数据，按过期丢弃。CMS 走固定 agg，
    // 与服务器无关，不因换服务器丢弃（丢了屏上只剩空态、没人重拉）。
    const loadServerKey = api.baseURL ?? "";
    const isStale = () =>
      get().selectedCategory !== loadCategory ||
      filtersKey(get().aggFilters) !== filtersKey(loadFilters) ||
      (!loadCategory.cmsType && (api.baseURL ?? "") !== loadServerKey);
    activeLoadCategory = selectedCategory;
    activeLoadFiltersKey = filtersKey(loadFilters);
    // 取消上一次加载的请求（同分类重复加载已被上面的 guard 拦下，走到这里
    // 一定是换了分类/筛选，旧请求的结果注定被 isStale 丢弃）。
    activeLoadController?.abort();
    const loadController = new AbortController();
    activeLoadController = loadController;
    const loadSignal = loadController.signal;

    if (selectedCategory.cmsType ? aggPage > 0 : pageStart > 0) {
      set({ loadingMore: true });
    }

    try {
      if (selectedCategory.type === "record") {
        const { isLoggedIn } = useAuthStore.getState();
        // 本地模式不要求登录：记录在 AsyncStorage 里，未配服务器/登录过期
        // 时也应可见（M3 只修了数据层回落，这层门控没区分存储类型）。
        // 只有服务端存储（redis）才必须登录。
        if (storageConfig.getStorageType() !== "localstorage" && !isLoggedIn) {
          set({ contentData: [], hasMore: false });
          return;
        }
        const records = await PlayRecordManager.getAll();
        if (isStale()) return;
        const rowItems = Object.entries(records)
          .map(([key, record]) => {
            // key 是 generateKey 拼的 `${source}+${id}`（source/id 里的 '+' 已转义），
            // 用 parseRecordKey 解析（与 app/favorites.tsx 同一处修法）
            const { source, id } = parseRecordKey(key);
            return {
              ...record,
              id,
              source,
              // total_time 为 0（保存时没拿到片长）时直接除会得到 Infinity/NaN，
              // 续播进度条拿去算宽度会直接坏掉
              progress: record.total_time > 0 ? Math.min(1, Math.max(0, record.play_time / record.total_time)) : 0,
              poster: record.cover,
              sourceName: record.source_name,
              episodeIndex: record.index,
              totalEpisodes: record.total_episodes,
              lastPlayed: record.save_time,
              play_time: record.play_time,
            };
          })
          // .filter((record) => record.progress !== undefined && record.progress > 0 && record.progress < 1)
          .sort((a, b) => (b.lastPlayed || 0) - (a.lastPlayed || 0));

        set({ contentData: rowItems, hasMore: false });
      } else if (selectedCategory.cmsType) {
        // CMS 分支必须放在豆瓣分支之前：CMS 分类同时残留 type 字段，
        // 判断顺序决定走哪条路；tag 在 CMS 模式下不生效。
        const cmsType = selectedCategory.cmsType;
        const nextPg = (get().aggPage || 0) + 1;

        // 回落豆瓣：仅首屏（nextPg === 1）回落；翻页失败不回落、不清空已有列表，
        // 直接抛到外层 catch 显示错误。回落不写 CMS 缓存。
        const fallbackToDouban = async () => {
          const cat = get().selectedCategory;
          const fallbackType = cat.type === "movie" ? "movie" : "tv";
          const fallbackTag = getCmsFallbackTag(cat);
          const doubanResult = await api.getDoubanData(fallbackType, fallbackTag, 20, 0, loadSignal);
          if (isStale()) return;
          // 与 getAggCategory 一致：先校验 list 是数组，异常结构抛有意义的错误（L9）
          if (!Array.isArray(doubanResult?.list)) {
            throw new Error("DOUBAN_INVALID_RESPONSE");
          }
          const doubanItems = dedupeRowItemsByTitle(
            doubanResult.list.map((item) => ({
              ...item,
              id: item.title,
              source: "douban",
            })) as RowItem[],
          );
          set({
            contentData: doubanItems,
            // 偏移按原始返回条数推进（去重后条数会让下次请求重叠）
            pageStart: doubanResult.list.length,
            aggPage: 0,
            hasMore: doubanResult.list.length !== 0,
            error: null,
            errorDetail: null,
            // 回落数据是豆瓣项，无地区/年代字段，筛选行隐藏。
            cmsFilterAvailable: false,
            aggFilterGroups: [],
          });
          lastDisplayedKey = getCacheKey(get().selectedCategory, loadFilters);
        };

        // 筛选已选时 agg 失败/空列表不再回落豆瓣：筛选是服务端做的，
        // 窄组合（如 英国+2020）首屏确实可能 0 条——回落会显示未筛的豆瓣
        // 内容并把 cmsFilterAvailable 置 false 卸掉筛选行，用户看到的就是
        // “点了筛选，列表没变，筛选行还消失了”。无筛选时保持回落。
        const hasActiveFilter = Object.values(loadFilters).some(Boolean);

        // 豆瓣回落走用户服务器的 /api/douban，未配服务器时回落必抛
        // API_URL_NOT_SET，只会把真正的 agg 网络错误掩盖成“请配置服务器地址”。
        // 无服务器时不回落：失败直接抛 agg 原错，空列表直接显示空态。
        const canFallbackToDouban = !!useSettingsStore.getState().apiBaseUrl?.trim();

        let result;
        try {
          // 筛选全部走服务端：area/year/lang/order 拼进 agg 请求参数，
          // cate/score 不提供、不拼参数、不做客户端过滤。
          result = await api.getAggCategory(cmsType, nextPg, loadFilters, loadSignal);
          if (isStale()) return;
        } catch (aggError) {
          if (isStale()) return;
          // 后台刷新失败不回落豆瓣：旧列表还在屏上，回落会把用户正在看的
          // 内容换成不相关的豆瓣榜单；失败只记日志，外层 catch 同样不写 error。
          if (isBackgroundRefresh && get().contentData.length > 0) {
            logger.warn("loadMoreData: background refresh agg failed, keeping displayed list", aggError);
            return;
          }
          if (nextPg === 1 && !hasActiveFilter && canFallbackToDouban) {
            await fallbackToDouban();
            return;
          }
          throw aggError;
        }
        // agg 成功但首屏空列表：无筛选时是异常（CMS 大类按 agg 设计
        // “宁可多不可空”），走回落；有筛选时是合法结果（窄组合确实没片），
        // 显示空状态、保留筛选行，用户可直接改筛选，不回落豆瓣。
        if (result.list.length === 0 && nextPg === 1) {
          // 后台刷新拿到空列表也不清空：旧列表还在屏上，空结果很可能是
          // 服务端一时抖动；保持旧列表，下次触发再试。
          if (isBackgroundRefresh && get().contentData.length > 0) {
            logger.warn("loadMoreData: background refresh got empty list, keeping displayed list");
            return;
          }
          if (hasActiveFilter) {
            set({
              contentData: [],
              pageStart: 0,
              aggPage: 1,
              hasMore: false,
              error: null,
              errorDetail: null,
              cmsFilterAvailable: true,
              // 空列表也保留服务端下发的筛选组（本页无结果不代表选项失效），
              // 面板不消失，用户可直接改筛选。
              aggFilterGroups: filterServerReliableGroups(result.filters ?? get().aggFilterGroups),
            });
            return;
          }
          if (!canFallbackToDouban) {
            // 无服务器可回落：agg 空列表即最终结果，显示空态，不抛错。
            set({
              contentData: [],
              pageStart: 0,
              aggPage: 1,
              hasMore: false,
              error: null,
              errorDetail: null,
              cmsFilterAvailable: false,
              aggFilterGroups: [],
            });
            return;
          }
          await fallbackToDouban();
          return;
        }

        // 筛选全部走服务端：列表就是服务端按 area/year/lang/order 筛过的结果，
        // 不做任何客户端过滤。
        const newItems = result.list.map(mapAggItem);
        const cacheKey = getCacheKey(selectedCategory, loadFilters);
        // 服务端下发的筛选选项组：只保留服务端可靠的 4 组（地区/年代/语言/
        // 排序），cate/score 组不存入、面板不出现；选项不硬编码。
        const filterGroups = filterServerReliableGroups(result.filters ?? []);
        // 筛选后 agg 的 pagecount 是虚值（实测固定 100，与真实可翻页数无关），
        // 翻页返回空列表时必须停下，否则一直翻一直空。
        const nextHasMore = newItems.length > 0 && nextPg < result.pagecount;

        if (nextPg === 1) {
          for (const [key, value] of dataCache.entries()) {
            if (!isValidCache(value)) {
              dataCache.delete(key);
            }
          }
          // 刷新已有键（重试/后台刷新重写首屏）不淘汰其它条目：
          // 先删旧键再写还顺带把该键移到 LRU 末尾。
          if (dataCache.has(cacheKey)) {
            dataCache.delete(cacheKey);
          } else if (dataCache.size >= MAX_CACHE_SIZE) {
            const oldestKey = Array.from(dataCache.keys())[0];
            dataCache.delete(oldestKey);
          }
          // 首屏截断与追加分支（L2）同款处理：单页返回超 40 条时 data
          // 被截断，若仍记 aggPage: 1 + hasMore: false，缓存命中后
          // loadMore 直接取第 2 页，第 41 条之后永久丢失。截断时记
          // aggPage: 0 + hasMore: true，下次 loadMore 重取第 1 页，
          // 去重补回截掉的条目（服务端页大小未证实，属防御性修复）。
          const dedupedFirst = dedupeRowItemsByTitle(newItems);
          const firstPageTruncated = dedupedFirst.length > MAX_ITEMS_PER_CACHE;
          dataCache.set(cacheKey, {
            data: dedupedFirst.slice(0, MAX_ITEMS_PER_CACHE),
            timestamp: Date.now(),
            type: selectedCategory.type || 'tv',
            hasMore: firstPageTruncated ? true : nextHasMore,
            pagecount: result.pagecount,
            aggPage: firstPageTruncated ? 0 : 1,
            pageStart: firstPageTruncated ? MAX_ITEMS_PER_CACHE : newItems.length,
            filterGroups,
          });
          set({
            contentData: dedupedFirst,
            pageStart: newItems.length,
            aggPage: 1,
            hasMore: nextHasMore,
            cmsFilterAvailable: true,
            aggFilterGroups: filterGroups,
            error: null,
            errorDetail: null,
          });
          lastDisplayedKey = cacheKey;
        } else {
          const existingCache = dataCache.get(cacheKey);
          if (existingCache && existingCache.data.length < MAX_ITEMS_PER_CACHE) {
            // 真 LRU：Map.set 不改变已有 key 的插入序，先删再设才移到末尾
            dataCache.delete(cacheKey);
            // aggPage 只在整页完整并入缓存时才推进：data 被 slice(0, 40) 截断
            // 时若仍记 nextPg，缓存命中后 contentData 只有 40 条、aggPage 已
            // 是下一页，loadMore 会直接跳过被截掉的那部分。保持旧 aggPage，
            // 下次 loadMore 重取同一页，去重会滤掉已有的，截掉的补回来。
            // 合并与屏上同口径按片名去重（第 29 轮）：原来原样拼接，agg
            // 换页重叠的同名片进缓存，切分类再回来命中缓存出重复卡片、
            // key 撞车；屏上追加分支有去重、豆瓣缓存分支也有，唯独这里漏了。
            const mergedData = dedupeRowItemsByTitle([...existingCache.data, ...newItems]);
            const truncated = mergedData.length > MAX_ITEMS_PER_CACHE;
            dataCache.set(cacheKey, {
              ...existingCache,
              data: mergedData.slice(0, MAX_ITEMS_PER_CACHE),
              // 截断时 hasMore 必须为 true：缓存只有 40 条却宣称“没有更多”，
              // 切分类再回来后尾部条目刷不出来，直到缓存过期。保持旧 aggPage
              // + hasMore=true，下次 loadMore 重取同一页，去重补回截掉的条目。
              hasMore: truncated ? true : nextHasMore,
              pagecount: result.pagecount,
              aggPage: truncated ? existingCache.aggPage : nextPg,
              pageStart: truncated
                ? MAX_ITEMS_PER_CACHE
                : (existingCache.pageStart ?? existingCache.data.length) + newItems.length,
            });
          }
          set((state) => {
            const deduped = dedupeRowItemsByTitle(newItems, state.contentData);
            return {
              contentData: [...state.contentData, ...deduped],
              // 偏移按原始返回条数推进：整页重复时 deduped 为 0，
              // 按去重后条数推进会原地重发同一页
              pageStart: state.pageStart + newItems.length,
              aggPage: nextPg,
              hasMore: nextHasMore,
              cmsFilterAvailable: true,
              aggFilterGroups: filterGroups,
              error: null,
              errorDetail: null,
            };
          });
        }
      } else if (selectedCategory.type && selectedCategory.tag) {
        const result = await api.getDoubanData(
          selectedCategory.type,
          selectedCategory.tag,
          20,
          pageStart,
          loadSignal
        );
        if (isStale()) return;

        // 与 getAggCategory 一致：先校验 list 是数组，异常结构抛有意义的错误（L9）
        if (!Array.isArray(result?.list)) {
          throw new Error("DOUBAN_INVALID_RESPONSE");
        }

        const rawItems = result.list.map((item) => ({
          ...item,
          id: item.title,
          source: "douban",
        })) as RowItem[];
        const newItems = dedupeRowItemsByTitle(rawItems);

        const cacheKey = getCacheKey(selectedCategory, undefined, loadServerKey);

        if (pageStart === 0) {
          // 清理过期缓存
          for (const [key, value] of dataCache.entries()) {
            if (!isValidCache(value)) {
              dataCache.delete(key);
            }
          }

          // 如果缓存太大，删除最旧的项
          // 刷新已有键（重试/后台刷新重写首屏）不淘汰其它条目：
          // 先删旧键再写还顺带把该键移到 LRU 末尾。
          if (dataCache.has(cacheKey)) {
            dataCache.delete(cacheKey);
          } else if (dataCache.size >= MAX_CACHE_SIZE) {
            const oldestKey = Array.from(dataCache.keys())[0];
            dataCache.delete(oldestKey);
          }

          // 限制缓存的数据条目数，但不限制显示的数据
          const cacheItems = newItems.slice(0, MAX_ITEMS_PER_CACHE);

          // 存储新缓存。缓存偏移：截断时记缓存条数（命中后重取重叠
          // 窗口靠去重补回），未截断记原始返回条数
          dataCache.set(cacheKey, {
            data: cacheItems,
            timestamp: Date.now(),
            type: selectedCategory.type,
            hasMore: true, // 始终为 true，因为我们允许继续加载
            pageStart:
              newItems.length > MAX_ITEMS_PER_CACHE ? cacheItems.length : rawItems.length,
          });

          set({
            contentData: newItems, // 使用完整的新数据
            // 偏移按原始返回条数推进（去重后条数会让下次请求重叠）
            pageStart: rawItems.length,
            hasMore: result.list.length !== 0,
            error: null,
            errorDetail: null,
          });
          lastDisplayedKey = cacheKey;
        } else {
          // 增量加载时更新缓存
          const existingCache = dataCache.get(cacheKey);
          if (existingCache) {
            // 只有当缓存数据少于最大限制时才更新缓存
            if (existingCache.data.length < MAX_ITEMS_PER_CACHE) {
              // 缓存里存去重后的条目：与屏上已有（含缓存本身）同名的不重复存
              const updatedData = [
                ...existingCache.data,
                ...dedupeRowItemsByTitle(newItems, existingCache.data),
              ];
              const limitedCacheData = updatedData.slice(0, MAX_ITEMS_PER_CACHE);
              const cacheTruncated = updatedData.length > MAX_ITEMS_PER_CACHE;

              // 真 LRU：Map.set 不改变已有 key 的插入序，先删再设才移到末尾
              dataCache.delete(cacheKey);
              dataCache.set(cacheKey, {
                ...existingCache,
                data: limitedCacheData,
                hasMore: true, // 始终为 true，因为我们允许继续加载
                pageStart: cacheTruncated
                  ? limitedCacheData.length
                  : (existingCache.pageStart ?? existingCache.data.length) + rawItems.length,
              });
            }
          }

          set((state) => {
            const deduped = dedupeRowItemsByTitle(newItems, state.contentData);
            return {
              contentData: [...state.contentData, ...deduped],
              // 偏移按原始返回条数推进：整页重复时 deduped 为 0，
              // 按去重后条数推进偏移原地不动、hasMore 仍 true，
              // 滚动会无限重发同一页请求
              pageStart: state.pageStart + rawItems.length,
              hasMore: result.list.length !== 0,
              error: null,
              errorDetail: null,
            };
          });
        }
      } else if (selectedCategory.tags) {
        // It's a container category, do not load content, but clear current content
        set({ contentData: [], hasMore: false });
      } else {
        set({ hasMore: false });
      }
    } catch (err: any) {
      // 分类已变：旧请求的错误不写给新分类
      if (isStale()) return;
      // 被取消的请求不写 error：同一切换会触发两次 fetchInitialData
      //（selectCategory + index effect），第二次会取消第一次；第一次的
      // AbortError 若写成“加载失败”，第二次成功后 error 还残留，首页
      // 显示报错屏、内容其实已加载成功。
      // 只看 loadSignal.aborted，不看 isCancelError：getAggCategory 内部
      // 15 秒超时 abort 也产生 AbortError，与调用方取消同形；加
      // isCancelError 会把 agg 超时（3 次重试后）也静默吞掉，首屏变
      // 错误空态、翻页静默停住。调用方取消必然伴随 loadSignal.aborted
      //（本函数内所有请求都传同一个 loadSignal），单看它已足够。
      if (loadSignal.aborted) return;
      // 归一化：抛出的不一定是 Error（如字符串），直接读 err.message.includes
      // 会在 catch 块内再抛 TypeError；非 Error 一律按空消息处理，走默认文案
      const msg = err instanceof Error ? err.message : "";
      // 原始错误值单独存一份（带 name，如 "AbortError: ..." /
      // "BODY_TIMEOUT_BREAKER_OPEN: agg ..."）：error 是友好文案，
      // 原始值才是定位依据，错误屏上单独一行显示（v1.7.7）。
      const rawDetail =
        err instanceof Error
          ? err.name && err.name !== "Error"
            ? `${err.name}: ${err.message}`
            : err.message
          : String(err ?? "");
      let errorMessage = "加载失败，请重试";

      if (msg === "API_URL_NOT_SET") {
        errorMessage = "请点击右上角设置按钮，配置您的服务器地址";
      } else if (msg === "VOD_CONFIG_NO_SERVER") {
        // 只配了点播链接（vod.json）时：CMS 内容照常走 agg，豆瓣榜单
        // / 热门剧集这类要 MoonTV 的分类才到这里，提示要配服务器，
        // 而不是笼统的“加载失败，请重试”。
        errorMessage = "该分类需要 MoonTV 服务器，当前只配置了点播链接";
      } else if (msg === "UNAUTHORIZED") {
        // 会话超时：API 层已尝试自动重登并重试，仍失败说明重登也没成功，
        // 此时才提示用户重新登录（登录框由 restoreSession 弹出）。
        errorMessage = "认证失败，请重新登录";
      } else if (msg === "DOUBAN_INVALID_RESPONSE") {
        errorMessage = "数据格式异常，请稍后重试";
      } else if (msg.includes("Network")) {
        errorMessage = "网络连接失败，请检查网络连接";
      } else if (msg.includes("timeout")) {
        errorMessage = "请求超时，请检查网络或服务器状态";
      } else if (msg.includes("404")) {
        errorMessage = "服务器API路径不正确，请检查服务器配置";
      } else if (msg.includes("500")) {
        errorMessage = "服务器内部错误，请联系管理员";
      } else if (msg.includes("403")) {
        errorMessage = "访问被拒绝，请检查权限设置";
      }

      // 后台刷新失败不写 error：旧列表还在屏上，写 error 会让首页弹错遮住
      // 已加载的内容；失败只记日志，下次触发再试。
      if (isBackgroundRefresh && get().contentData.length > 0) {
        logger.warn("loadMoreData: background refresh failed, keeping displayed list", err);
      } else {
        set({ error: errorMessage, errorDetail: rawDetail || errorMessage });
      }
    } finally {
      // 只清属于本次加载的标记与 loading：用控制器身份判断，不用分类/筛选
      // 身份——同分类二次加载时（selectCategory + 首页 effect 各调一次
      // fetchInitialData）两代的分类/筛选完全相同，旧请求的 finally 按
      // 分类身份会通过守卫，提前清掉新请求的防重标记（随后滚动触发的
      // loadMore 不再被挡，会 abort 新请求）并把 loading 置 false（新
      // 请求还在飞、contentData 已被第二轮清空，首页闪一下空态）。
      // 控制器身份是代次：只有最新一次加载的 controller 才等于
      // activeLoadController，被取代的旧请求什么都不清。
      if (activeLoadController === loadController) {
        activeLoadCategory = null;
        activeLoadFiltersKey = "";
        activeLoadController = null;
        set({ loading: false, loadingMore: false });
      }
    }
  },

  selectCategory: (category: Category) => {
    const currentCategory = get().selectedCategory;
    const cacheKey = getCacheKey(category);
    // 切换判定加 cmsType：CMS 分类切回豆瓣时，不能只靠 title/tag 判断，
    // 否则会残留上一模式的状态。

    if (currentCategory.title !== category.title || currentCategory.tag !== category.tag || currentCategory.cmsType !== category.cmsType) {
      set({
        selectedCategory: category,
        contentData: [],
        pageStart: 0,
        aggPage: 0,
        hasMore: true,
        error: null,
        errorDetail: null,
        // 旧分类的 loadMore 还在飞时切分类，旧请求 finally 因 isStale 跳过
        // 清理；缓存命中路径不发新请求，无人再清 loadingMore，底部转圈
        // 会永久显示——切分类时直接复位。
        loadingMore: false,
        // 切分类时筛选回到全部，不把上个分类的筛选带过来；
        // 面板收起、选项组清空，等新分类加载成功后再填。
        aggFilters: { ...EMPTY_AGG_FILTERS },
        aggFilterGroups: [],
        filtersVisible: false,
        cmsFilterAvailable: false,
      });
      // 分类变了，屏上旧数据作废，显示键清掉；新数据到了再记。
      lastDisplayedKey = null;

      if (category.type === 'record') {
        get().fetchInitialData().catch((error) => {
          logger.warn("selectCategory: fetchInitialData failed", error);
        });
        return;
      }

      const cachedData = dataCache.get(cacheKey);
      if (cachedData && isValidCache(cachedData)) {
        // 真 LRU：命中时把条目移到末尾（第 10 轮只修了 fetchInitialData，
        // selectCategory 是切分类的主路径，漏了就等于没修）
        dataCache.delete(cacheKey);
        dataCache.set(cacheKey, cachedData);
        set({
          contentData: cachedData.data,
          pageStart: cachedData.pageStart ?? cachedData.data.length,
          aggPage: category.cmsType ? (cachedData.aggPage ?? 1) : 0,
          hasMore: cachedData.hasMore,
          loading: false,
          cmsFilterAvailable: category.cmsType ? true : false,
          aggFilterGroups: filterServerReliableGroups(cachedData.filterGroups ?? []),
        });
        lastDisplayedKey = cacheKey;
      } else {
        // 删除过期缓存
        if (cachedData) {
          dataCache.delete(cacheKey);
        }
        get().fetchInitialData().catch((error) => {
          logger.warn("selectCategory: fetchInitialData failed", error);
        });
      }
    }
  },

  // 切筛选：值没变或不在 CMS 分类下不做事；否则记下新值并重拉首屏。
  // fetchInitialData 会按含筛选值的新缓存键查缓存，命中则直接用缓存。
  // 重载带 keepFilterRow：加载期间筛选面板不卸，电视焦点不丢。
  setAggFilter: (key: keyof AggFilters, value: string) => {
    const { aggFilters, selectedCategory } = get();
    if (aggFilters[key] === value) return;
    if (!selectedCategory?.cmsType) return;
    set({ aggFilters: { ...aggFilters, [key]: value } });
    get().fetchInitialData({ keepFilterRow: true });
  },

  clearAggFilters: () => {
    const { aggFilters, selectedCategory } = get();
    if (!selectedCategory?.cmsType) return;
    if (Object.values(aggFilters).every((v) => !v)) return;
    set({ aggFilters: { ...EMPTY_AGG_FILTERS } });
    get().fetchInitialData({ keepFilterRow: true });
  },

  toggleFilters: () => {
    set((state) => ({ filtersVisible: !state.filtersVisible }));
  },

  setFiltersVisible: (visible: boolean) => {
    set({ filtersVisible: visible });
  },

  refreshPlayRecords: async () => {
    const { apiBaseUrl } = useSettingsStore.getState();
    // 设置尚未加载完成（apiBaseUrl 为空）时无法判断登录态，直接跳过，
    // 避免冷启动首帧（子组件 focus 早于 loadSettings 完成）误删"最近播放"分类。
    if (!apiBaseUrl) return;
    await useAuthStore.getState().checkLoginStatus(apiBaseUrl);
    const { isLoggedIn } = useAuthStore.getState();
    // 本地模式不要求登录（同 loadMoreData record 分支）：未登录时删掉
    // “最近播放”分类，本地记录就永远看不到了
    if (storageConfig.getStorageType() !== "localstorage" && !isLoggedIn) {
      // updater 应为纯函数：selectCategory（含嵌套 set 与异步加载）不能在
      // updater 内调，时序脆弱；先算新分类，set 之后再切（分类为空时不切）。
      const { categories, selectedCategory } = get();
      if (!categories.some((c) => c.type === "record")) return;
      const newCategories = categories.filter((c) => c.type !== "record");
      set({ categories: newCategories });
      if (selectedCategory.type === "record" && newCategories.length > 0) {
        get().selectCategory(newCategories[0]);
      }
      return;
    }
    // getAll 失败不抛错：redis 模式下服务端抖动会让它抛错，LoginModal
    // 把 refreshPlayRecords 放在登录 try 内、凭据保存之前，抛错会被误报
    // 为“登录失败”且凭据不保存（实际已登录）；首页 useFocusEffect 调它
    // 也无 .catch。分类同步失败时记日志跳过即可，下次聚焦再试。
    let records: Awaited<ReturnType<typeof PlayRecordManager.getAll>>;
    try {
      records = await PlayRecordManager.getAll();
    } catch (error) {
      logger.warn("refreshPlayRecords: failed to load play records", error);
      return;
    }
    // 先算指纹再做分类同步：分类增减本身只取决于“有无记录”，不依赖指纹，
    // 仍按原逻辑跑；指纹只决定末尾要不要重拉首页数据
    const fingerprint = playRecordsFingerprint(records);
    const fingerprintUnchanged = fingerprint === lastPlayRecordsFingerprint;
    lastPlayRecordsFingerprint = fingerprint;
    // 条数是否变了：进度保存只推高 save_time、不改条数。单独记条数，
    // 供末尾判断用（见下）。
    const recordsCount = Object.keys(records).length;
    const recordsCountChanged = lastPlayRecordsCount === null || recordsCount !== lastPlayRecordsCount;
    lastPlayRecordsCount = recordsCount;
    const hasRecords = Object.keys(records).length > 0;
    // updater 应为纯函数（同本函数第一分支）：selectCategory（含嵌套 set 与
    // 异步加载）不能在 updater 内调；先算新分类，set 之后再切。另去掉
    // `|| null`（selectCategory 参数类型为 Category，传 null 会在
    // category.title 上抛 TypeError），分类为空时不切。
    const { categories, selectedCategory } = get();
    const recordCategoryExists = categories.some((c) => c.type === "record");
    if (hasRecords && !recordCategoryExists) {
      set({ categories: [initialCategories[0], ...categories] });
    } else if (!hasRecords && recordCategoryExists) {
      const newCategories = categories.filter((c) => c.type !== "record");
      set({ categories: newCategories });
      if (selectedCategory.type === "record" && newCategories.length > 0) {
        get().selectCategory(newCategories[0]);
      }
    }

    // 记录未变且当前不在“最近播放”分类：不用重拉首页数据，
    // 免掉一次全量重读 + 重排序 + 重渲染。
    // 只有条数变了（增删记录）才重载非 record 分类：进度保存只推高
    // save_time、不改条数，不影响当前 CMS/豆瓣网格；原来 save_time
    // 一变就全量重载，滚动中会清空列表并回顶。record 分类保持按指纹
    // （重播要重排最近播放顺序）。
    if (get().selectedCategory?.type !== "record") {
      if (!recordsCountChanged) return;
    } else if (fingerprintUnchanged) {
      return;
    }
    get().fetchInitialData().catch((error) => {
      logger.warn("refreshPlayRecords: fetchInitialData failed", error);
    });
  },

  clearError: () => {
    set({ error: null, errorDetail: null });
  },
}));

export default useHomeStore;
