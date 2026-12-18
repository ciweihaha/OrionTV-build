import { sanitizeCachedChannels, normalizeChannel } from '../m3u';
import { sanitizeEpgData } from '../epg';

describe('sanitizeCachedChannels（第 7 轮：M3U 磁盘缓存脏数据）', () => {
  it('非数组按空表', () => {
    expect(sanitizeCachedChannels(null)).toEqual([]);
    expect(sanitizeCachedChannels({})).toEqual([]);
    expect(sanitizeCachedChannels('x')).toEqual([]);
  });

  it('剔除 null/非对象/无合法 url 条目，不崩', () => {
    const channels = sanitizeCachedChannels([
      null,
      'x',
      { url: 123 },
      { name: '无地址' },
      { url: 'https://example.test/a.m3u8', name: '台A' },
    ]);
    expect(channels).toHaveLength(1);
    expect(channels[0].name).toBe('台A');
  });

  it('字段类型脏逐项回落，urls 非数组/含非字符串时只留合法线路', () => {
    const channels = sanitizeCachedChannels([
      { url: 'https://example.test/a.m3u8', name: 123, group: null, logo: 1, tvgId: {}, urls: 'https://example.test/b.m3u8' },
      { url: 'https://example.test/c.m3u8', name: '台C', urls: [123, 'https://example.test/d.m3u8', 'https://example.test/c.m3u8'] },
    ]);
    expect(channels[0].name).toBe('Unknown');
    expect(channels[0].group).toBe('Default');
    expect(channels[0].logo).toBe('');
    expect(channels[0].tvgId).toBe('');
    expect(channels[0].urls).toEqual(['https://example.test/a.m3u8']);
    expect(channels[1].urls).toEqual([
      'https://example.test/c.m3u8',
      'https://example.test/d.m3u8',
    ]);
  });

  it('normalizeChannel 线路封顶 20', () => {
    const urls = Array.from({ length: 30 }, (_, i) => `https://example.test/${i}.m3u8`);
    expect(normalizeChannel({ url: urls[0], urls }).urls).toHaveLength(20);
  });
});

describe('sanitizeEpgData（第 7 轮：EPG 磁盘缓存脏数据）', () => {
  it('channels 非普通对象按空表', () => {
    expect(sanitizeEpgData(null).channels).toEqual({});
    expect(sanitizeEpgData({ channels: [] }).channels).toEqual({});
    expect(sanitizeEpgData({ channels: 'x' }).channels).toEqual({});
  });

  it('剔除脏频道/脏节目，合法节目保留并按开始时间排序', () => {
    const data = sanitizeEpgData({
      channels: {
        cctv1: {
          name: 123,
          programmes: [
            { title: '晚间', startAt: 2000, endAt: 3000 },
            null,
            { title: '坏时间', startAt: 'x', endAt: 3000 },
            { title: '倒挂', startAt: 3000, endAt: 2000 },
            { title: '', startAt: 0, endAt: 1000 },
            { title: '早间', startAt: 1000, endAt: 2000 },
          ],
        },
        bad: 'x',
        noprogrammes: { name: '无节目台', programmes: 'x' },
      },
    });
    expect(Object.keys(data.channels).sort()).toEqual(['cctv1', 'noprogrammes']);
    expect(data.channels.cctv1.name).toBe('cctv1');
    expect(data.channels.cctv1.programmes.map((p) => p.title)).toEqual(['早间', '晚间']);
    expect(data.channels.noprogrammes.programmes).toEqual([]);
  });
});
