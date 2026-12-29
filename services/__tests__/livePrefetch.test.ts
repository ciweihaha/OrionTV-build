// 相邻频道清单预取（2026-12-27 直播卡顿排查）：只拉 .m3u8、
// TTL 内去重、失败静默。凤凰 FLV 长连接绝不能被 fetch。
import {
  LIVE_PREFETCH_MAX_TRACKED,
  LIVE_PREFETCH_TTL_MS,
  isPrefetchablePlaylistUrl,
  prefetchLivePlaylists,
} from '../m3u';

async function flush() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

function okResponse() {
  return {
    ok: true,
    headers: { get: () => null },
    body: undefined,
    text: async () => '#EXTM3U\n#EXTINF:6,\nseg.ts\n',
  };
}

describe('isPrefetchablePlaylistUrl', () => {
  it('.m3u8（含查询串）可预取', () => {
    expect(isPrefetchablePlaylistUrl('https://example.test/cctv1.m3u8')).toBe(true);
    expect(isPrefetchablePlaylistUrl('https://example.test/cctv1.m3u8?token=x')).toBe(true);
    expect(isPrefetchablePlaylistUrl('http://example.test/a.M3U8')).toBe(true);
  });

  it('FLV 长连接/无扩展名/非 http 一律不预取', () => {
    expect(isPrefetchablePlaylistUrl('https://example.test/fenghuang.flv')).toBe(false);
    expect(isPrefetchablePlaylistUrl('https://example.test/live/cctv1')).toBe(false);
    expect(isPrefetchablePlaylistUrl('rtmp://example.test/a.m3u8')).toBe(false);
    expect(isPrefetchablePlaylistUrl(null)).toBe(false);
    expect(isPrefetchablePlaylistUrl(undefined)).toBe(false);
    expect(isPrefetchablePlaylistUrl('')).toBe(false);
  });
});

describe('prefetchLivePlaylists', () => {
  const fetchMock = jest.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => okResponse());
    (globalThis as any).fetch = fetchMock;
  });

  it('只 fetch 清单地址，FLV 与空值跳过', async () => {
    prefetchLivePlaylists([
      'https://example.test/prev-a.m3u8',
      'https://example.test/fenghuang-a.flv',
      null,
      undefined,
      'https://example.test/next-a.m3u8',
    ]);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([
      'https://example.test/prev-a.m3u8',
      'https://example.test/next-a.m3u8',
    ]);
  });

  it('TTL 内同一清单只预取一次，过期后可再预取', async () => {
    const url = 'https://example.test/ttl.m3u8';
    const nowSpy = jest.spyOn(Date, 'now');
    try {
      nowSpy.mockReturnValue(1_000_000);
      prefetchLivePlaylists([url]);
      await flush();
      prefetchLivePlaylists([url]);
      await flush();
      expect(fetchMock).toHaveBeenCalledTimes(1);

      nowSpy.mockReturnValue(1_000_000 + LIVE_PREFETCH_TTL_MS + 1);
      prefetchLivePlaylists([url]);
      await flush();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('去重表封顶（第 21 轮）：超上限淘汰最旧，最新条目仍去重', async () => {
    const nowSpy = jest.spyOn(Date, 'now');
    try {
      // 用远未来时间让此前测试的条目全部过期、先被清理，不干扰计数
      nowSpy.mockReturnValue(2_000_000_000_000);
      const urls = Array.from(
        { length: LIVE_PREFETCH_MAX_TRACKED + 10 },
        (_, i) => `https://example.test/cap-${i}.m3u8`,
      );
      prefetchLivePlaylists(urls);
      await flush();
      expect(fetchMock).toHaveBeenCalledTimes(urls.length);

      // 最旧的已被淘汰：TTL 内再预取会重新 fetch；最新的仍在表内被去重
      prefetchLivePlaylists([urls[0], urls[urls.length - 1]]);
      await flush();
      expect(fetchMock).toHaveBeenCalledTimes(urls.length + 1);
      expect(fetchMock.mock.calls[fetchMock.mock.calls.length - 1][0]).toBe(urls[0]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('fetch 失败静默，不抛错', async () => {
    fetchMock.mockImplementation(async () => {
      throw new Error('network down');
    });
    expect(() => prefetchLivePlaylists(['https://example.test/fail.m3u8'])).not.toThrow();
    await flush();
    await flush();
  });
});
