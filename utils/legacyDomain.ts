import { BACKUP_VOD_CONFIG_URL, DEFAULT_VOD_CONFIG_URL } from "./vodConfig";

// 旧域名迁移（2026-12-16）：ciweihaha.win 已过期放弃，全部服务迁到
// ciweihaha.dpdns.org（子域名不变：live/ysp/movie 等）。老版本把默认
// 直播/点播地址存进了设置（非空），只改默认值救不了存量机器，读出时
// 必须把旧域名改写成新域名；直播收藏/上次频道里存的频道地址同理。
//
// 只改写主机名恰为 ciweihaha.win 或其子域名的地址：
// evilciweihaha.win、ciweihaha.win.evil.com 这类仿冒主机不碰，
// 解析不了的地址原样返回，绝不误改用户自填的第三方地址。

const LEGACY_HOST = "ciweihaha.win";
const NEW_HOST = "ciweihaha.dpdns.org";

export function migrateLegacyDomainUrl(url: string): string {
  if (!url || typeof url !== "string") return url;
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return url;
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== LEGACY_HOST && !host.endsWith(`.${LEGACY_HOST}`)) {
    return url;
  }
  parsed.hostname = host.slice(0, host.length - LEGACY_HOST.length) + NEW_HOST;
  return parsed.toString();
}

/**
 * 点播配置地址迁移（2026-12-28）：已断开的 vod 子域名（dpdns/win
 * 两种写法）与旧默认 live dpdns/vod.json 改到 workers.dev 主配置；
 * 用户自填的 MoonTV/第三方地址不动。直播/节目单地址仍走上面的
 * migrateLegacyDomainUrl，不经过这里。
 */
export function migrateVodConfigUrl(url: string): string {
  if (!url || typeof url !== "string") return url;
  const migrated = migrateLegacyDomainUrl(url);
  let parsed: URL;
  try {
    parsed = new URL(migrated.trim());
  } catch {
    return migrated;
  }
  if (parsed.hostname.toLowerCase() === "vod.ciweihaha.dpdns.org") {
    return DEFAULT_VOD_CONFIG_URL;
  }
  if (migrated.trim() === BACKUP_VOD_CONFIG_URL) return DEFAULT_VOD_CONFIG_URL;
  return migrated;
}
