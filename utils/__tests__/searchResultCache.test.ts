import { createSearchResultCache } from "../searchResultCache";

const TTL = 5 * 60 * 1000;
const A = "https://server-a.example";
const B = "https://server-b.example";

describe("searchResultCache", () => {
  it("同一服务器同一词命中，大小写/首尾空格归一化", () => {
    const cache = createSearchResultCache<string>(TTL, 50);
    cache.set(A, "  Dune ", ["x"], 1000);
    expect(cache.get(A, "dune", 2000)).toEqual(["x"]);
  });

  it("换服务器不串结果：旧服务器的缓存对新服务器未命中", () => {
    const cache = createSearchResultCache<string>(TTL, 50);
    cache.set(A, "dune", ["from-a"], 1000);
    expect(cache.get(B, "dune", 2000)).toBeNull();
    // 切回旧服务器仍可命中（TTL 内）
    expect(cache.get(A, "dune", 2000)).toEqual(["from-a"]);
  });

  it("TTL 到期未命中，且命中不续命", () => {
    const cache = createSearchResultCache<string>(TTL, 50);
    cache.set(A, "dune", ["x"], 1000);
    expect(cache.get(A, "dune", 1000 + TTL - 1)).toEqual(["x"]);
    expect(cache.get(A, "dune", 1000 + TTL)).toBeNull();
  });

  it("LRU：刚命中过的条目不被新条目淘汰", () => {
    const cache = createSearchResultCache<string>(TTL, 2);
    cache.set(A, "one", ["1"], 1000);
    cache.set(A, "two", ["2"], 1001);
    expect(cache.get(A, "one", 1002)).toEqual(["1"]); // 触碰 one
    cache.set(A, "three", ["3"], 1003); // 应淘汰 two，不是 one
    expect(cache.get(A, "one", 1004)).toEqual(["1"]);
    expect(cache.get(A, "two", 1004)).toBeNull();
    expect(cache.get(A, "three", 1004)).toEqual(["3"]);
  });

  it("刷新已有键不误淘汰其它条目", () => {
    const cache = createSearchResultCache<string>(TTL, 2);
    cache.set(A, "one", ["1"], 1000);
    cache.set(A, "two", ["2"], 1001);
    cache.set(A, "one", ["1-new"], 1002); // 已满，但只是刷新 one
    expect(cache.get(A, "one", 1003)).toEqual(["1-new"]);
    expect(cache.get(A, "two", 1003)).toEqual(["2"]);
  });
});
