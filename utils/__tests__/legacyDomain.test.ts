// 旧域名迁移（utils/legacyDomain.ts，2026-12-16）：
// ciweihaha.win 已放弃，存量设置/收藏里的旧地址读出时改写到
// ciweihaha.dpdns.org，子域名与路径不变；仿冒主机与第三方地址不碰。
import { migrateLegacyDomainUrl } from "../legacyDomain";

describe("旧域名迁移 migrateLegacyDomainUrl", () => {
  it("默认直播/点播/节目单地址改到新域名", () => {
    expect(migrateLegacyDomainUrl("https://live.ciweihaha.win/live.m3u")).toBe(
      "https://live.ciweihaha.dpdns.org/live.m3u",
    );
    expect(migrateLegacyDomainUrl("https://live.ciweihaha.win/vod.json")).toBe(
      "https://live.ciweihaha.dpdns.org/vod.json",
    );
    expect(migrateLegacyDomainUrl("https://ysp.ciweihaha.win/epg.xml")).toBe(
      "https://ysp.ciweihaha.dpdns.org/epg.xml",
    );
  });

  it("裸域名与子域名都改，查询串保留", () => {
    expect(migrateLegacyDomainUrl("https://ciweihaha.win/agg?ac=x")).toBe(
      "https://ciweihaha.dpdns.org/agg?ac=x",
    );
    expect(migrateLegacyDomainUrl("https://movie.ciweihaha.win")).toBe(
      "https://movie.ciweihaha.dpdns.org/",
    );
  });

  it("新域名、第三方地址原样返回", () => {
    expect(migrateLegacyDomainUrl("https://live.ciweihaha.dpdns.org/live.m3u")).toBe(
      "https://live.ciweihaha.dpdns.org/live.m3u",
    );
    expect(migrateLegacyDomainUrl("https://example.com/custom.m3u")).toBe(
      "https://example.com/custom.m3u",
    );
  });

  it("仿冒主机不误改", () => {
    expect(migrateLegacyDomainUrl("https://evilciweihaha.win/live.m3u")).toBe(
      "https://evilciweihaha.win/live.m3u",
    );
    expect(migrateLegacyDomainUrl("https://ciweihaha.win.evil.com/live.m3u")).toBe(
      "https://ciweihaha.win.evil.com/live.m3u",
    );
    expect(migrateLegacyDomainUrl("https://example.com/ciweihaha.win/live.m3u")).toBe(
      "https://example.com/ciweihaha.win/live.m3u",
    );
  });

  it("空与解析不了的地址原样返回", () => {
    expect(migrateLegacyDomainUrl("")).toBe("");
    expect(migrateLegacyDomainUrl("not a url")).toBe("not a url");
  });
});
