/**
 * 搜索结果短 TTL 内存缓存。
 *
 * 缓存键必须带服务器地址：搜索结果来自当前 MoonTV 服务器的源扇出，
 * 只按关键词缓存时，用户在设置里换了服务器（或登出换账号）后 5 分钟内
 * 搜同一词，拿到的是旧服务器的结果——卡片点进去 source/id 对不上新
 * 服务器，详情直接失败。键 = 服务器地址 + 归一化关键词，换服务器
 * 自然未命中、重新扇出；旧服务器条目留到 TTL/容量淘汰，不用手动清。
 *
 * 容量淘汰按 LRU：命中时把条目挪到队尾（原来按插入顺序淘汰，刚用过
 * 的热门词也可能被新词挤掉）；刷新已过期条目时先删旧键再写入，
 * 不误淘汰其它条目（原来 size>=上限就先淘汰最旧一条，哪怕本次只是
 * 刷新已有键、根本不占新名额）。
 */
export interface SearchResultCache<T> {
  get(server: string, term: string, now?: number): T[] | null;
  set(server: string, term: string, results: T[], now?: number): void;
}

export function createSearchResultCache<T>(
  ttlMs: number,
  maxEntries: number,
): SearchResultCache<T> {
  const entries = new Map<string, { at: number; results: T[] }>();
  const keyOf = (server: string, term: string) =>
    `${server}\n${term.trim().toLowerCase()}`;

  return {
    get(server, term, now = Date.now()) {
      const key = keyOf(server, term);
      const entry = entries.get(key);
      if (!entry) return null;
      if (now - entry.at >= ttlMs) {
        entries.delete(key);
        return null;
      }
      // LRU 触碰：挪到队尾，TTL 仍按写入时间算，不因命中续命
      entries.delete(key);
      entries.set(key, entry);
      return entry.results;
    },
    set(server, term, results, now = Date.now()) {
      const key = keyOf(server, term);
      // 刷新已有键不占新名额：先删旧键，避免误淘汰其它条目
      entries.delete(key);
      while (entries.size >= maxEntries) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
      entries.set(key, { at: now, results });
    },
  };
}
