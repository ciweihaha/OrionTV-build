import AsyncStorage from "@react-native-async-storage/async-storage";
import * as SecureStore from "expo-secure-store";
import { api, PlayRecord as ApiPlayRecord, Favorite as ApiFavorite } from "./api";
import { storageConfig } from "./storageConfig";
import { Logger } from '@/utils/Logger';
import { DEFAULT_VOD_CONFIG_URL } from '@/utils/vodConfig';
import { migrateLegacyDomainUrl, migrateVodConfigUrl } from '@/utils/legacyDomain';
import { utf8ByteLength } from '../utils/utf8ByteLength';
import {
  LiveReservation,
  pruneExpiredReservations,
  removeReservation,
  sanitizeReservations,
  toggleReservation,
} from '@/utils/liveReservation';
import type { EpgData } from "./epg";

const logger = Logger.withTag('Storage');

// --- Storage Keys ---
const STORAGE_KEYS = {
  SETTINGS: "mytv_settings",
  PLAYER_SETTINGS: "mytv_player_settings",
  FAVORITES: "mytv_favorites",
  PLAY_RECORDS: "mytv_play_records",
  SEARCH_HISTORY: "mytv_search_history",
  LOGIN_CREDENTIALS: "mytv_login_credentials",
  M3U_CACHE_PREFIX: "mytv_m3u_cache_",
  EPG_CACHE_PREFIX: "mytv_epg_cache_",
  LIVE_LAST_CHANNEL: "mytv_live_last_channel",
  LIVE_FAV_CHANNELS: "mytv_live_fav_channels",
  LIVE_RESERVATIONS: "mytv_live_reservations",
} as const;

/** 内置默认直播源：打开直播直接可用，不用用户手动填 M3U 地址。
 * 用户在设置里改成别的地址后以他的为准；只有空白（未填/清空）时才回落到这里。 */
export const DEFAULT_M3U_URL = "https://live.ciweihaha.dpdns.org/live.m3u";

/** 内置默认点播配置（vod.json）：新装默认就填它，首页不用配服务器直接出内容。
 * 详见 utils/vodConfig.ts（这里重导出，调用方沿用 storage 的导出习惯）。 */
export { DEFAULT_VOD_CONFIG_URL, BACKUP_VOD_CONFIG_URL } from "@/utils/vodConfig";

// --- Type Definitions (aligned with api.ts) ---
// Re-exporting for consistency, though they are now primarily API types
export type PlayRecord = ApiPlayRecord & {
  introEndTime?: number;
  outroStartTime?: number;
};
export type Favorite = ApiFavorite;

export interface PlayerSettings {
  introEndTime?: number;
  outroStartTime?: number;
  playbackRate?: number;
}

export interface AppSettings {
  apiBaseUrl: string;
  remoteInputEnabled: boolean;
  videoSource: {
    enabledAll: boolean;
    sources: {
      [key: string]: boolean;
    };
  };
  m3uUrl: string;
  /** 播到片头时自动跳到片头结束处（默认开启） */
  autoSkipIntro?: boolean;
  /** 没手动标记过片头时间时，默认跳过的片头时长（秒）；0 表示不用默认时长、只用手动标记 */
  introSkipSeconds?: number;
  /** 播到片尾附近时弹出下一集预告（默认开启） */
  nextEpisodeOverlayEnabled?: boolean;
  /** 无痕模式：开启后不写入播放记录（默认关闭） */
  incognitoMode?: boolean;
  /** 后台播放与画中画：切到后台继续播放音频，支持的设备自动进画中画（默认关闭） */
  backgroundPlayback?: boolean;
}

export interface LoginCredentials {
  username: string;
  password: string;
}

// --- Helper ---
// 记录键：`${source}+${id}`。source/id 里若含 '+'，直接拼接会碰撞——
// (source="a+b", id="c") 与 (source="a", id="b+c") 拼出同一个键，后者
// 会覆盖前者的记录。转义只针对分隔符 '+' 与转义符 '%' 本身，不含这两
// 者的键与旧格式逐字节相同（存量数据不受影响）。
const escapeKeyPart = (s: string) => s.replace(/%/g, "%25").replace(/\+/g, "%2B");
const unescapeKeyPart = (s: string) => s.replace(/%2B/g, "+").replace(/%25/g, "%");
const generateKey = (source: string, id: string) => `${escapeKeyPart(source)}+${escapeKeyPart(id)}`;

/** 解析记录键：按最后一个 '+' 切分后反转义（与 generateKey 配对） */
export function parseRecordKey(key: string): { source: string; id: string } {
  const sep = key.lastIndexOf("+");
  if (sep < 0) return { source: unescapeKeyPart(key), id: "" };
  return {
    source: unescapeKeyPart(key.slice(0, sep)),
    id: unescapeKeyPart(key.slice(sep + 1)),
  };
}

// 本地写序列化：AsyncStorage 读-改-写不是原子的，并发写会互相覆盖
// （播放记录节流保存与切集/标记片头同时写时，旧快照会盖掉新位置；
// 连续点两次收藏时，两次 toggle 可能读到同一个旧快照）。
// 一条 promise 链把本地写操作排队；链本身不断（任务抛错也不影响后续任务），
// 但调用方仍能拿到自己任务的抛错。
let localWriteChain: Promise<void> = Promise.resolve();
const enqueueLocalWrite = <T>(task: () => Promise<T>): Promise<T> => {
  const run = localWriteChain.then(task, task);
  localWriteChain = run.then(
    () => {},
    () => {},
  );
  return run;
};

// 服务端收藏切换也串行：API 路径的 toggle 是“先查后改”两次请求，连续点两次
// 收藏并发时都会读到同一个旧状态，结果是收藏两次还是收藏（应为取消收藏）
// ——与本地路径同类的竞态（第 15 轮只修了本地路径）
let apiToggleChain: Promise<void> = Promise.resolve();
const enqueueApiToggle = <T>(task: () => Promise<T>): Promise<T> => {
  const run = apiToggleChain.then(task, task);
  apiToggleChain = run.then(
    () => {},
    () => {},
  );
  return run;
};

// 读出校验（第 6 轮）：本地 blob / 服务端返回都可能脏（旧版本写坏、
// 服务端空值形态变化）。此前只在收藏频道/设置上做了类型校验，其余
// getAll 原样返回：存成 "null"/"[]"/"\"x\"" 时调用方 Object.entries、
// .filter、all[key]= 直接崩或写不进去（数组上挂 key，stringify 丢弃）。
// 统一：非普通对象按空表，值非对象的条目剔除，条数按写侧上限封顶。
const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);

function sanitizeRecordMap<T extends object>(
  value: unknown,
  maxEntries: number,
  // 超限保留策略：默认按插入序保留最新写入的尾部；带 save_time 的表
  // 传 true 按 save_time 保留最新（与写侧淘汰口径一致）。
  bySaveTime = false,
): Record<string, T> {
  if (!isPlainRecord(value)) return {};
  const entries = Object.entries(value).filter(([, v]) => isPlainRecord(v)) as [string, T][];
  if (entries.length <= maxEntries) return Object.fromEntries(entries);
  const kept = bySaveTime
    ? entries
        .sort((a, b) => ((b[1] as { save_time?: number }).save_time || 0) - ((a[1] as { save_time?: number }).save_time || 0))
        .slice(0, maxEntries)
    : entries.slice(entries.length - maxEntries);
  return Object.fromEntries(kept);
}

const MAX_FAVORITES = 1000;
const MAX_SEARCH_HISTORY = 20;

// --- PlayerSettingsManager (Uses AsyncStorage) ---
/** 播放器个性化设置上限（仅用户自定义过片头/片尾/倍速的条目才会写入） */
const MAX_PLAYER_SETTINGS = 200;

export class PlayerSettingsManager {
  static async getAll(): Promise<Record<string, PlayerSettings>> {
    try {
      const data = await AsyncStorage.getItem(STORAGE_KEYS.PLAYER_SETTINGS);
      return sanitizeRecordMap<PlayerSettings>(data ? JSON.parse(data) : {}, MAX_PLAYER_SETTINGS);
    } catch (error) {
      logger.info("Failed to get all player settings:", error);
      return {};
    }
  }

  static async get(source: string, id: string): Promise<PlayerSettings | null> {
    const perfStart = performance.now();
    logger.info(`[PERF] PlayerSettingsManager.get START - source: ${source}, id: ${id}`);
    
    const allSettings = await this.getAll();
    const result = allSettings[generateKey(source, id)] || null;
    
    const perfEnd = performance.now();
    logger.info(`[PERF] PlayerSettingsManager.get END - took ${(perfEnd - perfStart).toFixed(2)}ms, found: ${!!result}`);
    
    return result;
  }

  static async save(source: string, id: string, settings: PlayerSettings): Promise<void> {
    return enqueueLocalWrite(async () => {
      const allSettings = await this.getAll();
      const key = generateKey(source, id);
      // Only save if there are actual values to save
      if (settings.introEndTime !== undefined || settings.outroStartTime !== undefined || settings.playbackRate !== undefined) {
        allSettings[key] = { ...allSettings[key], ...settings };
        // 超限时按插入顺序淘汰最旧条目（字符串 key 保持插入序）
        const keys = Object.keys(allSettings);
        if (keys.length > MAX_PLAYER_SETTINGS) {
          keys.slice(0, keys.length - MAX_PLAYER_SETTINGS).forEach((k) => delete allSettings[k]);
        }
      } else {
        // 全是 undefined：只删本次显式传入的字段（如清除片头标记时传入的
        // introEndTime），保留未提及的字段（如倍速）。旧逻辑整条删 key，
        // 播放中每次节流保存（PlayRecordManager.save 不带 playbackRate）
        // 都会把已存的倍速删掉，下次打开视频倍速回到 1x。
        const existing = allSettings[key];
        if (existing) {
          if ("introEndTime" in settings) delete existing.introEndTime;
          if ("outroStartTime" in settings) delete existing.outroStartTime;
          if ("playbackRate" in settings) delete existing.playbackRate;
          if (
            existing.introEndTime === undefined &&
            existing.outroStartTime === undefined &&
            existing.playbackRate === undefined
          ) {
            delete allSettings[key];
          }
        }
      }
      await AsyncStorage.setItem(STORAGE_KEYS.PLAYER_SETTINGS, JSON.stringify(allSettings));
    });
  }

  static async remove(source: string, id: string): Promise<void> {
    return enqueueLocalWrite(async () => {
      const allSettings = await this.getAll();
      delete allSettings[generateKey(source, id)];
      await AsyncStorage.setItem(STORAGE_KEYS.PLAYER_SETTINGS, JSON.stringify(allSettings));
    });
  }

  static async clearAll(): Promise<void> {
    return enqueueLocalWrite(async () => {
      await AsyncStorage.removeItem(STORAGE_KEYS.PLAYER_SETTINGS);
    });
  }
}

// --- FavoriteManager (Dynamic: API or LocalStorage) ---
export class FavoriteManager {
  private static getStorageType() {
    return storageConfig.getStorageType();
  }

  static async getAll(): Promise<Record<string, Favorite>> {
    if (this.getStorageType() === "localstorage") {
      try {
        const data = await AsyncStorage.getItem(STORAGE_KEYS.FAVORITES);
        return sanitizeRecordMap<Favorite>(data ? JSON.parse(data) : {}, MAX_FAVORITES, true);
      } catch (error) {
        logger.info("Failed to get all local favorites:", error);
        return {};
      }
    }
    // 服务端空收藏可能返回 null：直接返回会让调用方 Object.entries(null) 抛错，
    // 收藏页变错误态；空对象才是“无收藏”的正确表示。
    const data = await api.getFavorites();
    return sanitizeRecordMap<Favorite>(data, MAX_FAVORITES, true);
  }

  static async save(source: string, id: string, item: Favorite): Promise<void> {
    const key = generateKey(source, id);
    if (this.getStorageType() === "localstorage") {
      return enqueueLocalWrite(async () => {
        const allFavorites = await this.getAll();
        allFavorites[key] = { ...item, save_time: Date.now() };
        await AsyncStorage.setItem(STORAGE_KEYS.FAVORITES, JSON.stringify(allFavorites));
      });
    }
    await api.addFavorite(key, item);
  }

  static async remove(source: string, id: string): Promise<void> {
    const key = generateKey(source, id);
    if (this.getStorageType() === "localstorage") {
      return enqueueLocalWrite(async () => {
        const allFavorites = await this.getAll();
        delete allFavorites[key];
        await AsyncStorage.setItem(STORAGE_KEYS.FAVORITES, JSON.stringify(allFavorites));
      });
    }
    await api.deleteFavorite(key);
  }

  static async isFavorited(source: string, id: string): Promise<boolean> {
    const key = generateKey(source, id);
    if (this.getStorageType() === "localstorage") {
      const allFavorites = await this.getAll();
      return !!allFavorites[key];
    }
    const favorite = await api.getFavorites(key);
    return favorite !== null;
  }

  static async toggle(source: string, id: string, item: Favorite): Promise<boolean> {
    // 整段“查-改”放进同一个写任务：否则连续点两次收藏，两次都会读到同一个旧快照，
    // 结果是收藏两次还是收藏（应为取消收藏）。
    // 注意：任务里直接读写，不调本类的 save/remove（它们自己也会进队，会死锁）。
    if (this.getStorageType() === "localstorage") {
      return enqueueLocalWrite(async () => {
        const key = generateKey(source, id);
        const allFavorites = await this.getAll();
        if (allFavorites[key]) {
          delete allFavorites[key];
          await AsyncStorage.setItem(STORAGE_KEYS.FAVORITES, JSON.stringify(allFavorites));
          return false;
        }
        allFavorites[key] = { ...item, save_time: Date.now() };
        await AsyncStorage.setItem(STORAGE_KEYS.FAVORITES, JSON.stringify(allFavorites));
        return true;
      });
    }
    // 服务端路径也要串行（enqueueApiToggle）：两次 toggle 并发时都会读到
    // 同一个旧状态，收藏两次还是收藏（应为取消收藏）
    return enqueueApiToggle(async () => {
      const isFav = await this.isFavorited(source, id);
      if (isFav) {
        await this.remove(source, id);
        return false;
      } else {
        await this.save(source, id, item);
        return true;
      }
    });
  }

  static async clearAll(): Promise<void> {
    if (this.getStorageType() === "localstorage") {
      return enqueueLocalWrite(async () => {
        await AsyncStorage.removeItem(STORAGE_KEYS.FAVORITES);
      });
    }
    await api.deleteFavorite();
  }
}

// --- PlayRecordManager (Dynamic: API or LocalStorage) ---
/** 本地播放记录上限：防止 AsyncStorage 无限增长（Android 单 key 约 6MB 上限） */
const MAX_PLAY_RECORDS = 200;

export class PlayRecordManager {
  private static getStorageType() {
    return storageConfig.getStorageType();
  }

  // 读原始 PLAY_RECORDS blob（不经 getAll 合并）：getAll 会把 PlayerSettings
  // 合并进每条记录，save/remove 若用它读回再写回，标记值就被永久写进 blob，
  // 清除标记后旧值仍在 blob 里，下次 getAll 又合并回来（标记“复活”）。
  private static async getRawLocalRecords(): Promise<Record<string, PlayRecord>> {
    try {
      const data = await AsyncStorage.getItem(STORAGE_KEYS.PLAY_RECORDS);
      return sanitizeRecordMap<PlayRecord>(data ? JSON.parse(data) : {}, MAX_PLAY_RECORDS, true);
    } catch (error) {
      logger.info("Failed to get raw local play records:", error);
      return {};
    }
  }

  // 剥离播放器设置字段：历史 blob 可能已被旧 bug 污染（标记值写进了记录），
  // 写回前统一剥离，既防新污染也逐步清理旧数据
  private static stripPlayerSettings(records: Record<string, PlayRecord>): void {
    for (const key in records) {
      const r = records[key] as Partial<PlayRecord> & Partial<PlayerSettings>;
      if (r && typeof r === "object") {
        delete r.introEndTime;
        delete r.outroStartTime;
        delete r.playbackRate;
      }
    }
  }

  static async getAll(): Promise<Record<string, PlayRecord>> {
    const perfStart = performance.now();
    const storageType = this.getStorageType();
    logger.info(`[PERF] PlayRecordManager.getAll START - storageType: ${storageType}`);
    
    let apiRecords: Record<string, PlayRecord> = {};
    if (storageType === "localstorage") {
      try {
        const data = await AsyncStorage.getItem(STORAGE_KEYS.PLAY_RECORDS);
        apiRecords = sanitizeRecordMap<PlayRecord>(data ? JSON.parse(data) : {}, MAX_PLAY_RECORDS, true);
        // 剥离 blob 里可能残留的设置字段（旧 bug 污染）：否则已清除的标记
        // 会在合并时复活——localSettings 没有该 key 时 spread 删不掉它
        this.stripPlayerSettings(apiRecords);
      } catch (error) {
        logger.info("Failed to get all local play records:", error);
        return {};
      }
    } else {
      const apiStart = performance.now();
      logger.info(`[PERF] API getPlayRecords START`);
      
      apiRecords = sanitizeRecordMap<PlayRecord>(await api.getPlayRecords(), MAX_PLAY_RECORDS, true);
      
      const apiEnd = performance.now();
      logger.info(`[PERF] API getPlayRecords END - took ${(apiEnd - apiStart).toFixed(2)}ms, records: ${Object.keys(apiRecords).length}`);
    }

    const localSettings = await PlayerSettingsManager.getAll();
    const mergedRecords: Record<string, PlayRecord> = {};
    for (const key in apiRecords) {
      mergedRecords[key] = {
        ...apiRecords[key],
        ...localSettings[key],
      };
    }
    
    const perfEnd = performance.now();
    logger.info(`[PERF] PlayRecordManager.getAll END - took ${(perfEnd - perfStart).toFixed(2)}ms, total records: ${Object.keys(mergedRecords).length}`);
    
    return mergedRecords;
  }

  static async save(source: string, id: string, record: Omit<PlayRecord, "save_time">): Promise<void> {
    const key = generateKey(source, id);
    const { introEndTime, outroStartTime, ...apiRecord } = record;

    // Player settings are always saved locally
    await PlayerSettingsManager.save(source, id, { introEndTime, outroStartTime });

    // 无痕模式：只拦截播放记录（最近播放/断点续播）写入，片头片尾标记等
    // 播放器个性化设置不受影响，收藏也不受影响。
    const { incognitoMode } = await SettingsManager.get();
    if (incognitoMode) {
      logger.info("[INCOGNITO] Skip saving play record");
      return;
    }

    if (this.getStorageType() === "localstorage") {
      return enqueueLocalWrite(async () => {
        // 读原始 blob 而非 getAll（合并版）：否则 PlayerSettings 会被写进记录
        const allRecords = await this.getRawLocalRecords();
        const fullRecord = { ...apiRecord, save_time: Date.now() };
        allRecords[key] = { ...allRecords[key], ...fullRecord };
        // 超限时按 save_time 淘汰最旧的记录
        const keys = Object.keys(allRecords);
        if (keys.length > MAX_PLAY_RECORDS) {
          keys
            .sort((a, b) => (allRecords[a].save_time || 0) - (allRecords[b].save_time || 0))
            .slice(0, keys.length - MAX_PLAY_RECORDS)
            .forEach((k) => delete allRecords[k]);
        }
        // 剥离设置字段：历史 blob 可能已被旧 bug 污染，写回前清理
        this.stripPlayerSettings(allRecords);
        await AsyncStorage.setItem(STORAGE_KEYS.PLAY_RECORDS, JSON.stringify(allRecords));
      });
    } else {
      await api.savePlayRecord(key, apiRecord);
    }
  }

  static async get(source: string, id: string): Promise<PlayRecord | null> {
    const perfStart = performance.now();
    const key = generateKey(source, id);
    const storageType = this.getStorageType();
    logger.info(`[PERF] PlayRecordManager.get START - source: ${source}, id: ${id}, storageType: ${storageType}`);
    
    const records = await this.getAll();
    const result = records[key] || null;
    
    const perfEnd = performance.now();
    logger.info(`[PERF] PlayRecordManager.get END - took ${(perfEnd - perfStart).toFixed(2)}ms, found: ${!!result}`);
    
    return result;
  }

  static async remove(source: string, id: string): Promise<void> {
    const key = generateKey(source, id);
    await PlayerSettingsManager.remove(source, id); // Always remove local settings

    if (this.getStorageType() === "localstorage") {
      return enqueueLocalWrite(async () => {
        // 读原始 blob 而非 getAll（合并版），写回前剥离设置字段（同 save）
        const allRecords = await this.getRawLocalRecords();
        delete allRecords[key];
        this.stripPlayerSettings(allRecords);
        await AsyncStorage.setItem(STORAGE_KEYS.PLAY_RECORDS, JSON.stringify(allRecords));
      });
    } else {
      await api.deletePlayRecord(key);
    }
  }

  static async clearAll(): Promise<void> {
    await PlayerSettingsManager.clearAll(); // Always clear local settings

    if (this.getStorageType() === "localstorage") {
      return enqueueLocalWrite(async () => {
        await AsyncStorage.removeItem(STORAGE_KEYS.PLAY_RECORDS);
      });
    } else {
      await api.deletePlayRecord();
    }
  }
}

function sanitizeSearchHistory(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    // trim 后再去重/入表（第 30 轮）：add 写侧已 trim，读侧原来原样
    // 保留，服务端/旧数据里的 " 庆余年 " 与 "庆余年" 会成两个历史
    // chip，点带空白的那个还会按带空白的词去搜。
    const term = item.trim();
    if (!term || seen.has(term)) continue;
    seen.add(term);
    out.push(term);
    if (out.length >= MAX_SEARCH_HISTORY) break;
  }
  return out;
}

// --- SearchHistoryManager (Dynamic: API or LocalStorage) ---
export class SearchHistoryManager {
  private static getStorageType() {
    return storageConfig.getStorageType();
  }

  static async get(): Promise<string[]> {
    if (this.getStorageType() === "localstorage") {
      try {
        const data = await AsyncStorage.getItem(STORAGE_KEYS.SEARCH_HISTORY);
        return sanitizeSearchHistory(data ? JSON.parse(data) : []);
      } catch (error) {
        logger.info("Failed to get local search history:", error);
        return [];
      }
    }
    // 服务端空历史可能返回 null：直接返回会让调用方 setSearchHistory(null)，
    // 搜索页渲染 searchHistory.map 时白屏；空数组才是“无历史”的正确表示。
    return sanitizeSearchHistory(await api.getSearchHistory());
  }

  static async add(keyword: string): Promise<void> {
    const trimmed = keyword.trim();
    if (!trimmed) return;

    if (this.getStorageType() === "localstorage") {
      return enqueueLocalWrite(async () => {
        let history = await this.get();
        history = [trimmed, ...history.filter((k) => k !== trimmed)].slice(0, MAX_SEARCH_HISTORY);
        await AsyncStorage.setItem(STORAGE_KEYS.SEARCH_HISTORY, JSON.stringify(history));
      });
    }
    await api.addSearchHistory(trimmed);
  }

  static async clear(): Promise<void> {
    if (this.getStorageType() === "localstorage") {
      return enqueueLocalWrite(async () => {
        await AsyncStorage.removeItem(STORAGE_KEYS.SEARCH_HISTORY);
      });
    }
    await api.deleteSearchHistory();
  }
}

// --- M3U 列表缓存（V1.5：直播页秒进） ---
/** m3u 磁盘缓存有效期（毫秒）：7 天内直接用缓存，后台刷新成功后更新 */
const M3U_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** 缓存 JSON 体积上限：超大列表不落盘（AsyncStorage 单 key 6MB 上限的一半，留安全余量） */
const MAX_M3U_CACHE_BYTES = 3 * 1024 * 1024;

export interface M3uCacheEntry {
  ts: number;
  channels: { id: string; name: string; url: string; logo: string; group: string; tvgId: string; urls: string[] }[];
}

/**
 * 三轮闭环 R1：M3U/EPG 磁盘缓存共用一份实现（原两类各抄一遍
 * get/save/clear 约 110 行，改一处漏一处）。差异只有 key 前缀、TTL、
 * 载荷校验与日志名，全部参数化；行为与原实现逐项一致：
 * - get：体积按 UTF-8 字节预检超限视为未命中；ts 缺失/非数字当过期
 *   （否则 NaN 比较恒 false，损坏缓存永不过期）；
 * - save/clear 走 enqueueLocalWrite 串行，防 save 与 clear 并发时
 *   缓存被删/旧数据复活；超体积不落盘。
 */
async function getDiskCache<T extends { ts: number }>(
  keyPrefix: string,
  url: string,
  ttlMs: number,
  isValid: (entry: T) => boolean,
  logName: string,
): Promise<T | null> {
  try {
    const data = await AsyncStorage.getItem(keyPrefix + url);
    if (!data) return null;
    // 体积预检：按 UTF-8 字节算（中文列表用 data.length 会少算约 3 倍）
    if (utf8ByteLength(data) > MAX_M3U_CACHE_BYTES) return null;
    const entry = JSON.parse(data) as T;
    if (!entry || typeof entry !== "object" || Array.isArray(entry) || !isValid(entry)) return null;
    // ts 须有限数字且不能在未来（留 5 分钟时钟偏差）：未来 ts 时
    // Date.now()-ts 为负恒不超 TTL，损坏缓存会永不过期（第 7 轮）
    const now = Date.now();
    if (
      typeof entry.ts !== "number" || !Number.isFinite(entry.ts) ||
      entry.ts > now + 5 * 60 * 1000 || now - entry.ts > ttlMs
    ) return null;
    return entry;
  } catch (error) {
    logger.info(`Failed to get ${logName} cache:`, error);
    return null;
  }
}

function saveDiskCache<T>(keyPrefix: string, url: string, entry: T, logName: string): Promise<void> {
  return enqueueLocalWrite(async () => {
    try {
      const json = JSON.stringify(entry);
      // utf8ByteLength 只算一次：大列表 JSON 是 MB 级，逐字符扫两遍浪费
      const byteLength = utf8ByteLength(json);
      if (byteLength > MAX_M3U_CACHE_BYTES) {
        logger.info(`${logName} cache skipped (too large): ${byteLength} bytes`);
        return;
      }
      await AsyncStorage.setItem(keyPrefix + url, json);
    } catch (error) {
      logger.info(`Failed to save ${logName} cache:`, error);
    }
  });
}

function clearDiskCache(keyPrefix: string, logName: string): Promise<void> {
  return enqueueLocalWrite(async () => {
    try {
      const keys = await AsyncStorage.getAllKeys();
      const cacheKeys = keys.filter((k) => k.startsWith(keyPrefix));
      // AsyncStorage 3.x 已移除 multiRemove，改用 removeItem 逐个删除
      if (cacheKeys.length > 0) await Promise.all(cacheKeys.map((k) => AsyncStorage.removeItem(k)));
    } catch (error) {
      logger.info(`Failed to clear ${logName} cache:`, error);
    }
  });
}

export class M3uCacheManager {
  static get(m3uUrl: string): Promise<M3uCacheEntry | null> {
    return getDiskCache<M3uCacheEntry>(
      STORAGE_KEYS.M3U_CACHE_PREFIX,
      m3uUrl,
      M3U_CACHE_TTL_MS,
      (entry) => Array.isArray(entry.channels),
      "m3u",
    );
  }

  static save(m3uUrl: string, channels: M3uCacheEntry["channels"]): Promise<void> {
    return saveDiskCache(STORAGE_KEYS.M3U_CACHE_PREFIX, m3uUrl, { ts: Date.now(), channels }, "m3u");
  }

  static clear(): Promise<void> {
    return clearDiskCache(STORAGE_KEYS.M3U_CACHE_PREFIX, "m3u");
  }
}

// --- EPG 节目单缓存（直播面板节目单秒显，与 M3U 缓存同款模式） ---
/** EPG 磁盘缓存有效期（毫秒）：节目单每天凌晨更新，6 小时内直接用缓存 */
const EPG_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

export interface EpgCacheEntry {
  ts: number;
  data: EpgData;
}

export class EpgCacheManager {
  static get(epgUrl: string): Promise<EpgCacheEntry | null> {
    return getDiskCache<EpgCacheEntry>(
      STORAGE_KEYS.EPG_CACHE_PREFIX,
      epgUrl,
      EPG_CACHE_TTL_MS,
      (entry) => !!entry.data && !!entry.data.channels && typeof entry.data.channels === "object",
      "epg",
    );
  }

  static save(epgUrl: string, data: EpgData): Promise<void> {
    return saveDiskCache(STORAGE_KEYS.EPG_CACHE_PREFIX, epgUrl, { ts: Date.now(), data }, "epg");
  }

  static clear(): Promise<void> {
    return clearDiskCache(STORAGE_KEYS.EPG_CACHE_PREFIX, "epg");
  }
}

// --- 直播频道偏好（V1.5：上次频道 + 频道收藏） ---
export interface LiveLastChannel {
  url: string;
  name: string;
}

export class LiveChannelPrefsManager {
  /** 记住上次观看的直播频道（按 url 恢复，列表刷新后仍能定位） */
  static async getLastChannel(): Promise<LiveLastChannel | null> {
    try {
      const data = await AsyncStorage.getItem(STORAGE_KEYS.LIVE_LAST_CHANNEL);
      if (!data) return null;
      const parsed = JSON.parse(data) as LiveLastChannel;
      if (!parsed || typeof parsed.url !== "string" || !parsed.url.trim()) return null;
      // 旧域名迁移：存量上次频道地址可能是旧域名，读出时改写（同设置）
      // trim 与频道列表同口径：带空白的地址与列表 url 比对不上，恢复失败
      parsed.url = migrateLegacyDomainUrl(parsed.url.trim());
      parsed.name = typeof parsed.name === "string" ? parsed.name.trim() : "";
      return parsed;
    } catch (error) {
      logger.info("Failed to get last live channel:", error);
      return null;
    }
  }

  static async saveLastChannel(channel: LiveLastChannel): Promise<void> {
    try {
      await AsyncStorage.setItem(STORAGE_KEYS.LIVE_LAST_CHANNEL, JSON.stringify(channel));
    } catch (error) {
      logger.info("Failed to save last live channel:", error);
    }
  }

  /** 收藏的直播频道（本地存储，不进点播收藏体系；上限 100 防无限增长） */
  static async getFavChannels(): Promise<LiveLastChannel[]> {
    try {
      const data = await AsyncStorage.getItem(STORAGE_KEYS.LIVE_FAV_CHANNELS);
      if (!data) return [];
      const parsed = JSON.parse(data) as LiveLastChannel[];
      // 三轮闭环 R3：读侧与写侧同口径——原来非数组脏数据原样返回
      // （调用方 .some/.map 直接崩）、条数也不封顶（写侧上限 100，
      // 脏/旧数据可远超）。非数组按无收藏，过滤无 url 条目，截到 100。
      if (!Array.isArray(parsed)) return [];
      // 空/纯空白 url 丢弃、trim、迁移后按 url 去重、name 类型脏回落
      // 空串，封顶在去重之后（第 30 轮）：原来只判 typeof string，
      // 空 url 与重复条目原样保留、还先 slice 占满 100 名额把真收藏
      // 挤掉；新旧域名两条迁移后变同一 url 也重复，取消收藏只删
      // 第一条、星标还在。旧域名迁移与新 m3u 地址对齐（同设置迁移）。
      const seenUrls = new Set<string>();
      const favs: LiveLastChannel[] = [];
      for (const fav of parsed) {
        if (!fav || typeof fav.url !== "string" || !fav.url.trim()) continue;
        const url = migrateLegacyDomainUrl(fav.url.trim());
        if (seenUrls.has(url)) continue;
        seenUrls.add(url);
        favs.push({
          url,
          name: typeof fav.name === "string" ? fav.name.trim() : "",
        });
        if (favs.length >= 100) break;
      }
      return favs;
    } catch (error) {
      logger.info("Failed to get favorite live channels:", error);
      return [];
    }
  }

  static async toggleFavChannel(channel: LiveLastChannel): Promise<boolean> {
    // 整段“查-改”放进同一个写任务：否则连点两次菜单键，两次都会读到同一个旧列表
    return enqueueLocalWrite(async () => {
      const favs = await this.getFavChannels();
      const idx = favs.findIndex((c) => c.url === channel.url);
      if (idx >= 0) {
        favs.splice(idx, 1);
        await AsyncStorage.setItem(STORAGE_KEYS.LIVE_FAV_CHANNELS, JSON.stringify(favs));
        return false; // 已取消收藏
      }
      favs.unshift({ url: channel.url, name: channel.name });
      if (favs.length > 100) favs.length = 100;
      await AsyncStorage.setItem(STORAGE_KEYS.LIVE_FAV_CHANNELS, JSON.stringify(favs));
      return true; // 已收藏
    });
  }

  static isFavChannels(favs: LiveLastChannel[], url: string): boolean {
    return favs.some((c) => c.url === url);
  }
}

export type { LiveReservation };

/**
 * 直播节目预约（本地存储，与收藏频道同一套 AsyncStorage + 写串行）。
 * 读出时校验脏数据并清理已结束的预约；写操作整段进写队列，
 * 连按 OK 两次不会读到同一旧快照把取消吞掉。
 */
export class LiveReservationManager {
  static async getAll(nowMs: number = Date.now()): Promise<LiveReservation[]> {
    try {
      const data = await AsyncStorage.getItem(STORAGE_KEYS.LIVE_RESERVATIONS);
      if (!data) return [];
      return pruneExpiredReservations(sanitizeReservations(JSON.parse(data)), nowMs);
    } catch (error) {
      logger.info("Failed to get live reservations:", error);
      return [];
    }
  }

  /** 切换一条预约，返回切换后的全表与本次是加入、取消还是因已满被拒 */
  static async toggle(
    item: LiveReservation,
  ): Promise<{ list: LiveReservation[]; added: boolean; rejected: boolean }> {
    return enqueueLocalWrite(async () => {
      const current = await this.getAll();
      const result = toggleReservation(current, item);
      await AsyncStorage.setItem(
        STORAGE_KEYS.LIVE_RESERVATIONS,
        JSON.stringify(result.list),
      );
      return result;
    });
  }

  /** 按唯一键删除一条（提醒弹过后调用，防重复弹），返回删除后的全表 */
  static async remove(key: string): Promise<LiveReservation[]> {
    return enqueueLocalWrite(async () => {
      const current = await this.getAll();
      const next = removeReservation(current, key);
      await AsyncStorage.setItem(STORAGE_KEYS.LIVE_RESERVATIONS, JSON.stringify(next));
      return next;
    });
  }
}

// --- SettingsManager (Uses AsyncStorage) ---
export class SettingsManager {
  static async get(): Promise<AppSettings> {
    const defaultSettings: AppSettings = {
      apiBaseUrl: DEFAULT_VOD_CONFIG_URL,
      remoteInputEnabled: true,
      videoSource: {
        enabledAll: true,
        sources: {},
      },
      m3uUrl: DEFAULT_M3U_URL,
      autoSkipIntro: true,
      introSkipSeconds: 90,
      nextEpisodeOverlayEnabled: true,
      incognitoMode: false,
      backgroundPlayback: false,
    };
    try {
      const data = await AsyncStorage.getItem(STORAGE_KEYS.SETTINGS);
      if (!data) return defaultSettings;
      const parsed = JSON.parse(data);
      const merged: AppSettings = { ...defaultSettings, ...(isPlainRecord(parsed) ? parsed : {}) };
      // 直播源空白（老版本存的 "" 或用户清空后保存）时回落到内置默认地址，
      // 否则已装好的机器打开直播还是“未配置直播源”；用户填过的非空地址不受影响。
      // 类型脏数据（旧版本/手工改坏）：非字符串地址、非布尔开关、
      // 非有限数秒数一律回落默认，否则 .trim() 抛错整份设置被丢弃。
      if (typeof merged.m3uUrl !== "string") merged.m3uUrl = DEFAULT_M3U_URL;
      if (typeof merged.apiBaseUrl !== "string") merged.apiBaseUrl = DEFAULT_VOD_CONFIG_URL;
      // 存量地址可能带首尾空格/换行（旧版本原样落盘，远程输入粘贴常见）：
      // 读侧与写侧同口径 trim，否则升级后直播/服务器请求仍拼错（第 26 轮）
      merged.m3uUrl = merged.m3uUrl.trim();
      merged.apiBaseUrl = merged.apiBaseUrl.trim();
      for (const k of ["remoteInputEnabled", "autoSkipIntro", "nextEpisodeOverlayEnabled", "incognitoMode", "backgroundPlayback"] as const) {
        if (typeof merged[k] !== "boolean") merged[k] = defaultSettings[k] ?? false;
      }
      if (typeof merged.introSkipSeconds !== "number" || !Number.isFinite(merged.introSkipSeconds) || merged.introSkipSeconds < 0) {
        merged.introSkipSeconds = defaultSettings.introSkipSeconds;
      }
      if (!merged.m3uUrl || !merged.m3uUrl.trim()) {
        merged.m3uUrl = DEFAULT_M3U_URL;
      }
      // 点播配置空白（老版本存的 "" 或用户清空后保存）时同样回落到内置
      // vod.json：v1.7.11 起点播链接是默认预填的，用户真想清空也清不掉
      // （与上面 m3uUrl 同款逻辑）；用户填过的非空地址不受影响。
      if (!merged.apiBaseUrl || !merged.apiBaseUrl.trim()) {
        merged.apiBaseUrl = DEFAULT_VOD_CONFIG_URL;
      }
      // 旧域名迁移（2026-12-16）：老版本存进设置的默认地址是非空的旧
      // 域名（ciweihaha.win 已放弃），读出时改写到新域名，否则存量
      // 机器升级后直播/点播仍打死地址；第三方地址不碰（见 legacyDomain）。
      if (typeof merged.m3uUrl === "string") {
        merged.m3uUrl = migrateLegacyDomainUrl(merged.m3uUrl);
      }
      if (typeof merged.apiBaseUrl === "string") {
        merged.apiBaseUrl = migrateVodConfigUrl(merged.apiBaseUrl);
      }
      // videoSource 深合并：已存的部分 videoSource（如旧版本缺 sources）不能
      // 整体覆盖默认值，否则 detailStore 访问 videoSource.sources[r.key] 抛 TypeError
      const savedVideoSource = (parsed as Partial<AppSettings>)?.videoSource;
      merged.videoSource = {
        ...defaultSettings.videoSource,
        ...(isPlainRecord(savedVideoSource) ? savedVideoSource : {}),
      };
      if (!isPlainRecord(merged.videoSource.sources)) {
        merged.videoSource.sources = {};
      } else {
        // sources 值应为布尔开关，脏值剔除（detailStore 按真值判断，
        // 字符串 "false" 会被当开启）。
        for (const [k, v] of Object.entries(merged.videoSource.sources)) {
          if (typeof v !== "boolean") delete merged.videoSource.sources[k];
        }
      }
      if (typeof merged.videoSource.enabledAll !== "boolean") {
        merged.videoSource.enabledAll = defaultSettings.videoSource.enabledAll;
      }
      return merged;
    } catch (error) {
      logger.info("Failed to get settings:", error);
      return defaultSettings;
    }
  }

  static async save(settings: Partial<AppSettings>): Promise<void> {
    return enqueueLocalWrite(async () => {
      const currentSettings = await this.get();
      const updatedSettings = { ...currentSettings, ...settings };
      await AsyncStorage.setItem(STORAGE_KEYS.SETTINGS, JSON.stringify(updatedSettings));
    });
  }

  static async reset(): Promise<void> {
    // 必须走写队列：直接 removeItem 会绕过队列，若有 save 在排队/在途，
    // remove 先执行、save 后写入，设置就“复活”了。
    return enqueueLocalWrite(async () => {
      await AsyncStorage.removeItem(STORAGE_KEYS.SETTINGS);
    });
  }
}

// --- LoginCredentialsManager (Uses expo-secure-store) ---
// 安全说明：登录凭据必须存放在系统级安全存储（iOS Keychain / Android Keystore），
// 而不是 AsyncStorage（明文）。SecureStore 在设备锁定时加密，卸载 App 后由系统清理。
export class LoginCredentialsManager {
  static async get(): Promise<LoginCredentials | null> {
    try {
      const data = await SecureStore.getItemAsync(STORAGE_KEYS.LOGIN_CREDENTIALS);
      if (!data) return null;
      const parsed = JSON.parse(data) as LoginCredentials;
      if (!parsed || typeof parsed.username !== "string" || !parsed.username ||
          typeof parsed.password !== "string" || !parsed.password) return null;
      return parsed;
    } catch (error) {
      logger.info("Failed to get login credentials:", error);
      return null;
    }
  }

  static async save(credentials: LoginCredentials): Promise<void> {
    try {
      await SecureStore.setItemAsync(
        STORAGE_KEYS.LOGIN_CREDENTIALS,
        JSON.stringify(credentials)
      );
      // 兼容：清理旧版存在 AsyncStorage 里的明文凭据
      await AsyncStorage.removeItem(STORAGE_KEYS.LOGIN_CREDENTIALS);
    } catch (error) {
      // 记日志后必须 rethrow：静默吞掉会让调用方以为保存成功，下次
      // 启动自动登录时才发现凭据不在（LoginModal 会据此提示用户）。
      logger.error("Failed to save login credentials:", error);
      throw error;
    }
  }

  static async clear(): Promise<void> {
    try {
      await SecureStore.deleteItemAsync(STORAGE_KEYS.LOGIN_CREDENTIALS);
      // 兼容：同时清理旧版明文残留
      await AsyncStorage.removeItem(STORAGE_KEYS.LOGIN_CREDENTIALS);
    } catch (error) {
      // 同 save：调用方（authStore logout）已有 try/catch，会记日志并
      // 继续退出流程；这里 rethrow 是为了让调用方知道清理没成功。
      logger.error("Failed to clear login credentials:", error);
      throw error;
    }
  }
}
