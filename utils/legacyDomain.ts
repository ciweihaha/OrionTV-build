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
