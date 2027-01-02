import { Logger } from '@/utils/Logger';
import { M3uCacheManager } from './storage';
import { readTextWithLimit } from './httpBody';

const logger = Logger.withTag('M3U');

export interface Channel {
  id: string;
  name: string;
  url: string;
  logo: string;
  group: string;
  /** tvg-id：与节目单 XMLTV 的 channel id 是同一套，用于匹配 EPG */
  tvgId: string;
  /** 该频道全部线路（同名频道合并而来）；url 恒等于 urls[0] */
  urls: string[];
}

/** 频道数上限：正常列表几百台，脏列表封顶防渲染/内存失控。
 *  磁盘缓存读出（sanitizeCachedChannels）与网络解析（parseM3U）同口径：
 *  以前只有缓存路径封顶，网络拉到的超大列表（5MB 内可塞数万台）会
 *  全量进列表渲染，电视上直接卡死。 */
const MAX_CHANNELS = 10_000;
/** 单频道线路上限：同名合并正常几条，脏列表封顶（同上，两条路径同口径） */
const MAX_CHANNEL_URLS = 20;

export const parseM3U = (m3uText: string): Channel[] => {
  const parsedChannels: Channel[] = [];
  // 同一个流地址在列表里出现多次时只留第一条：重复行会让直播列表出现
  // 完全相同的两个频道（数字换台、收藏比对都按 URL 来，也会跟着错乱）
  const seenUrls = new Set<string>();
  const lines = m3uText.split('\n');
  let currentChannelInfo: Partial<Channel> | null = null;

  for (const line of lines) {
    const trimmedLine = line.trim();
    if (trimmedLine.startsWith('#EXTINF:')) {
      currentChannelInfo = {}; // Start a new channel
      // 台名前的逗号：属性值里可能有逗号（group-title="A,B"），台名里也可能有
      // （"CCTV-1,高清"）——取第一个不在双引号内的逗号；原来用 lastIndexOf，
      // 台名带逗号时会被截成后半截
      let commaIndex = -1;
      let inQuotes = false;
      for (let i = 8; i < trimmedLine.length; i++) {
        const ch = trimmedLine[i];
        if (ch === '"') inQuotes = !inQuotes;
        else if (ch === ',' && !inQuotes) {
          commaIndex = i;
          break;
        }
      }
      if (commaIndex !== -1) {
        currentChannelInfo.name = trimmedLine.substring(commaIndex + 1).trim();
        const attributesPart = trimmedLine.substring(8, commaIndex);
        const logoMatch = attributesPart.match(/tvg-logo="([^"]*)"/i);
        if (logoMatch && logoMatch[1]) {
          currentChannelInfo.logo = logoMatch[1];
        }
        const groupMatch = attributesPart.match(/group-title="([^"]*)"/i);
        if (groupMatch && groupMatch[1]) {
          currentChannelInfo.group = groupMatch[1];
        }
        // tvg-id 与节目单 channel 的 id 是同一套：名字写法不同时
        // （直播源“CCTV综合”、节目单“CCTV-1 综合”），节目单按名
        // 查不到，靠它兜底（与天光云影 M3uIptvParser 同款）
        const tvgIdMatch = attributesPart.match(/tvg-id="([^"]*)"/i);
        if (tvgIdMatch && tvgIdMatch[1]) {
          currentChannelInfo.tvgId = tvgIdMatch[1];
        }
      } else {
        // 没有分隔逗号：后面那段是时长/属性不是台名，留空走 'Unknown' 兜底
        currentChannelInfo.name = '';
      }
    } else if (currentChannelInfo && trimmedLine && !trimmedLine.startsWith('#') && trimmedLine.includes('://')) {
      currentChannelInfo.url = trimmedLine;
      if (seenUrls.has(currentChannelInfo.url)) {
        currentChannelInfo = null; // 重复地址：丢弃这一条
        continue;
      }
      seenUrls.add(currentChannelInfo.url);
      currentChannelInfo.id = currentChannelInfo.url; // Use URL as ID
      
      // Ensure all required fields are present, providing defaults if necessary
      const finalChannel: Channel = {
        id: currentChannelInfo.id,
        url: currentChannelInfo.url,
        name: currentChannelInfo.name || 'Unknown',
        logo: currentChannelInfo.logo || '',
        group: currentChannelInfo.group || 'Default',
        tvgId: currentChannelInfo.tvgId || '',
        urls: [currentChannelInfo.url],
      };

      parsedChannels.push(finalChannel);
      currentChannelInfo = null; // Reset for the next channel
    }
  }
  // 同名频道合并多线路（与天光云影 IptvParser.buildGroupList 同款）：
  // 同一台名出现多次（不同地址）时只留一条频道，地址并进 urls，
  // 遥控器左右键在各线路间切换；顺序以首次出现为准
  return mergeSameNameChannels(parsedChannels);
};

/** 同名频道合并：地址并进 urls，第一条的台名/分组/tvg-id 为准 */
function mergeSameNameChannels(channels: Channel[]): Channel[] {
  const merged: Channel[] = [];
  const byName = new Map<string, Channel>();
  for (const ch of channels) {
    // 无名频道（name 为 'Unknown' 兜底值）不参与合并：所有无名频道
    // 都叫 'Unknown'，按名合并会把它们并成一条，台就丢了。
    if (ch.name === 'Unknown') {
      if (merged.length < MAX_CHANNELS) merged.push(ch);
      continue;
    }
    const existing = byName.get(ch.name);
    if (!existing) {
      // 合并结果封顶（与磁盘缓存读出同口径）：超限后新台名不再入表，
      // 已入表频道的后续线路仍可并入（至 urls 上限）
      if (merged.length >= MAX_CHANNELS) continue;
      byName.set(ch.name, ch);
      merged.push(ch);
      continue;
    }
    for (const u of ch.urls) {
      if (existing.urls.length >= MAX_CHANNEL_URLS) break;
      if (!existing.urls.includes(u)) existing.urls.push(u);
    }
    if (!existing.tvgId && ch.tvgId) existing.tvgId = ch.tvgId;
    if (!existing.logo && ch.logo) existing.logo = ch.logo;
  }
  return merged;
}


/** 旧版磁盘缓存没有 tvgId/urls 字段：读出后补默认值，避免上层读到 undefined。
 *  第 7 轮：字段类型脏（name 是数字、urls 是字符串等）也逐项回落——
 *  原来只判 nullish，数字台名会让上层 toLowerCase 直接崩。 */
export function normalizeChannel(ch: Partial<Channel> & { url: string }): Channel {
  // 与 parseM3U 同口径 trim（第 30 轮）：网络解析的行/台名都 trim 过，
  // 缓存里带首尾空白的 url 与收藏/上次频道/新列表的同址比对不上，
  // 台名带空白也躲过同名合并。id 恒等于 url（parseM3U 的不变量）：
  // 缓存保留任意旧 id 时，刷新后新列表 id=url，当前频道按 id 定位
  // 找不到、FlatList key 也与新列表不一致；脏缓存同 id 多台更直接撞 key。
  const url = ch.url.trim();
  const rawUrls: unknown[] = Array.isArray(ch.urls) ? ch.urls : [];
  const urls: string[] = [];
  for (const u of [url, ...rawUrls]) {
    if (typeof u === 'string') {
      const trimmed = u.trim();
      if (trimmed && !urls.includes(trimmed)) urls.push(trimmed);
    }
    if (urls.length >= MAX_CHANNEL_URLS) break;
  }
  const name = typeof ch.name === 'string' ? ch.name.trim() : '';
  const group = typeof ch.group === 'string' ? ch.group.trim() : '';
  return {
    id: url,
    name: name || 'Unknown',
    url,
    logo: typeof ch.logo === 'string' ? ch.logo.trim() : '',
    group: group || 'Default',
    tvgId: typeof ch.tvgId === 'string' ? ch.tvgId.trim() : '',
    urls,
  };
}

/** 磁盘缓存读出校验：非数组按空、剔除非对象/无合法 url 条目、条数封顶。
 *  原来只判 Array.isArray，[null] 这类脏缓存会在 normalizeChannel 崩。 */
export function sanitizeCachedChannels(raw: unknown): Channel[] {
  if (!Array.isArray(raw)) return [];
  const channels: Channel[] = [];
  // 与 parseM3U 同口径去重/合并（第 30 轮）：原来缓存路径原样保留
  // 同 url 重复台与同名多条（网络路径只留第一条/合并多线路），脏或
  // 旧版缓存会出重复卡、FlatList key（item.id=url）撞车，数字换台与
  // 收藏比对也跟着错乱。先按 url 去重，再同名合并 urls。
  const seenUrls = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const ch = item as Partial<Channel>;
    if (typeof ch.url !== 'string' || !ch.url.trim()) continue;
    const normalized = normalizeChannel({ ...ch, url: ch.url });
    if (seenUrls.has(normalized.url)) continue;
    seenUrls.add(normalized.url);
    channels.push(normalized);
  }
  return mergeSameNameChannels(channels);
}

// M3U 拉取超时（毫秒）
const M3U_FETCH_TIMEOUT_MS = 15_000;
// M3U 播放列表最大体积：频道列表通常 < 1MB，5MB 已足够（R13）
const MAX_M3U_BYTES = 5 * 1024 * 1024;

export const fetchAndParseM3u = async (m3uUrl: string): Promise<Channel[]> => {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), M3U_FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(m3uUrl, { signal: controller.signal });
    if (!response.ok) {
      throw new Error(`Failed to fetch M3U: ${response.statusText}`);
    }
    // 流式读取并限制体积：防超大列表占满内存（R13）。体读取用共享工具的
    // 独立超时 race（M6）：RN 下 response.text() 无法被 fetch 的 AbortSignal
    // 中断，只靠上面的定时器，慢速滴流的服务端能让调用挂起远超 15 秒。
    const m3uText = await readTextWithLimit(response, MAX_M3U_BYTES, M3U_FETCH_TIMEOUT_MS, controller.signal);
    if (m3uText === null) {
      logger.info(`M3U playlist exceeded ${MAX_M3U_BYTES} bytes, rejected: ${m3uUrl.substring(0, 80)}`);
      return [];
    }
    return parseM3U(m3uText);
  } catch (error) {
    logger.info("Error fetching or parsing M3U:", error);
    return []; // Return empty array on error
  } finally {
    clearTimeout(timeoutId);
  }
};

export const getPlayableUrl = (originalUrl: string | null): string | null => {
  if (!originalUrl) {
    return null;
  }
  // 直播流地址直接播放（历史代理方案已下线）。
  return originalUrl;
};

// ---------- V1.5：直播列表缓存（秒进直播页） ----------
// 内存缓存：会话内复用解析结果，避免重复解析大列表
const m3uMemCache = new Map<string, Channel[]>();

/**
 * 读取缓存的频道列表：内存 → 磁盘（7 天有效）。未命中返回空数组。
 * 配合 refreshM3u 使用：先用缓存即时渲染，再拉网络更新。
 */
export const getCachedM3u = async (m3uUrl: string): Promise<Channel[]> => {
  const mem = m3uMemCache.get(m3uUrl);
  if (mem && mem.length > 0) return mem;
  const disk = await M3uCacheManager.get(m3uUrl);
  if (disk) {
    // 旧版缓存没有 tvgId/urls：归一化后再用；脏条目剔除（第 7 轮）
    const channels = sanitizeCachedChannels(disk.channels);
    if (channels.length > 0) m3uMemCache.set(m3uUrl, channels);
    return channels;
  }
  return [];
};

/**
 * 从网络刷新频道列表并写入两级缓存；失败或空列表返回空数组（不覆盖旧缓存）。
 */
export const refreshM3u = async (m3uUrl: string): Promise<Channel[]> => {
  const channels = await fetchAndParseM3u(m3uUrl);
  if (channels.length > 0) {
    m3uMemCache.set(m3uUrl, channels);
    await M3uCacheManager.save(m3uUrl, channels);
  }
  return channels;
};

// ---------- 相邻频道清单预取（2026-12-27 直播卡顿排查） ----------
// 实测换台慢的主因是取票/上游冷启动：冷请求首字节 3–5 秒，重复请求
// 降到 1 秒内。落到一个台后把上下相邻台的 HLS 清单先拉一遍，服务端
// 取票被预热，用户真切过去时清单已是热的。只拉清单、不拉分片，
// 流量可忽略；结果直接丢弃（播放器切台时会自己拉，预热的是服务端）。
//
// 守卫：
// - 只预取 .m3u8 清单：凤凰三台是 FLV 长连接，fetch 它等于开一条
//   流式下载，绝不能碰；无扩展名/其他格式同样跳过；
// - 同一 URL 20 秒内只预取一次（清单窗口 36–48 秒，票热度够用），
//   在途请求去重——快速连按换台不会打出请求风暴；
// - 8 秒超时、响应体 256KB 上限、失败静默（预取是优化，不是功能）。

/** 同一清单两次预取的最小间隔 */
export const LIVE_PREFETCH_TTL_MS = 20_000;
const LIVE_PREFETCH_TIMEOUT_MS = 8_000;
const LIVE_PREFETCH_MAX_BYTES = 256 * 1024;

const prefetchLastAt = new Map<string, number>();
const prefetchInFlight = new Set<string>();
/** 预取去重表上限：带签名参数的清单地址会不断换新 URL，长开直播页时
 *  旧条目若永不清理，Map 只增不减（电视内存小）。超限先清过期条目，
 *  仍超限按插入顺序淘汰最旧的（被淘汰的至多多预取一次，无功能影响）。 */
export const LIVE_PREFETCH_MAX_TRACKED = 512;

function prunePrefetchTracking(now: number): void {
  if (prefetchLastAt.size < LIVE_PREFETCH_MAX_TRACKED) return;
  for (const [url, at] of prefetchLastAt) {
    if (now - at >= LIVE_PREFETCH_TTL_MS) prefetchLastAt.delete(url);
  }
  while (prefetchLastAt.size >= LIVE_PREFETCH_MAX_TRACKED) {
    const oldest = prefetchLastAt.keys().next().value;
    if (oldest === undefined) break;
    prefetchLastAt.delete(oldest);
  }
}

/** 是否是可预取的 HLS 清单地址（http/https 且路径以 .m3u8 结尾） */
export function isPrefetchablePlaylistUrl(url: string | null | undefined): url is string {
  if (!url || typeof url !== 'string') return false;
  if (!/^https?:\/\//i.test(url)) return false;
  const path = url.split(/[?#]/, 1)[0];
  return /\.m3u8$/i.test(path);
}

/**
 * 预取一批频道清单预热取票（fire-and-forget，永不抛错）。
 * 调用方传相邻频道的主线路地址即可，去重/TTL 在这里统一处理。
 */
export function prefetchLivePlaylists(urls: readonly (string | null | undefined)[]): void {
  const now = Date.now();
  for (const url of urls) {
    if (!isPrefetchablePlaylistUrl(url)) continue;
    if (prefetchInFlight.has(url)) continue;
    const last = prefetchLastAt.get(url);
    if (last !== undefined && now - last < LIVE_PREFETCH_TTL_MS) continue;
    // 刷新已有条目不占新名额；只有新 URL 入表前才需要腾位置。
    // 刷新时先删再写，把条目挪到队尾，避免刚刷新的被当最旧淘汰。
    if (last === undefined) prunePrefetchTracking(now);
    else prefetchLastAt.delete(url);
    prefetchLastAt.set(url, now);
    prefetchInFlight.add(url);
    void (async () => {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), LIVE_PREFETCH_TIMEOUT_MS);
      try {
        const response = await fetch(url, { signal: controller.signal });
        if (response.ok) {
          // 读完清单体再丢弃：只拿响应头就断开，服务端可能取消取票
          await readTextWithLimit(
            response,
            LIVE_PREFETCH_MAX_BYTES,
            LIVE_PREFETCH_TIMEOUT_MS,
            controller.signal,
          );
        }
      } catch {
        // 预取失败静默：切台时播放器照常自己拉，最多回到优化前
      } finally {
        clearTimeout(timeoutId);
        prefetchInFlight.delete(url);
      }
    })();
  }
}

