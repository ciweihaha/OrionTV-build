// 回归（第28轮）：收藏条目没有 id/source 字段（Favorite 只有
// cover/title/source_name/...，稳定身份在 favoritesStore 拼的 key 里），
// CustomScrollView 的 keyExtractor 原来只认 id/source，收藏列表全部
// 回落到下标 key。取消收藏/刷新删掉靠前一条后，后面每张卡的 key 整体
// 前移，React 把下一张卡复用到上一张的实例上（焦点态/海报状态串卡，
// TV 上焦点会落到错的卡）。keyExtractor 应优先认 item.key。
import * as React from "react";
import renderer, { act } from "react-test-renderer";
import { FlatList, Text } from "react-native";
import CustomScrollView from "../CustomScrollView";

jest.mock("expo-router", () => ({
  useFocusEffect: jest.fn(),
}));

jest.mock("@/hooks/useResponsiveLayout", () => ({
  useResponsiveLayout: () => ({
    deviceType: "tablet",
    spacing: 16,
    columns: 3,
    cardWidth: 200,
    cardHeight: 300,
  }),
}));

const favorites = [
  { key: "srcA+1", title: "收藏甲", cover: "", source_name: "源A" },
  { key: "srcB+2", title: "收藏乙", cover: "", source_name: "源B" },
];
const renderItem = ({ item }: { item: any }) => <Text>{item.title}</Text>;

describe("CustomScrollView 收藏条目稳定 key", () => {
  it("无 id/source 的收藏条目用 item.key 作 key，不用下标", () => {
    let root!: renderer.ReactTestRenderer;
    act(() => {
      root = renderer.create(
        <CustomScrollView data={favorites} renderItem={renderItem} />,
      );
    });
    const list = root.root.findByType(FlatList);
    const keyExtractor = list.props.keyExtractor;
    // 旧代码：两条都回落下标 "0"/"1"，删掉甲后乙的 key 从 "1" 变 "0"。
    expect(keyExtractor(favorites[0], 0)).toBe("srcA+1");
    expect(keyExtractor(favorites[1], 1)).toBe("srcB+2");
    // 删掉第一条后，乙在新数组里下标变 0，key 必须不变
    expect(keyExtractor(favorites[1], 0)).toBe("srcB+2");
  });

  it("有 id/source 的搜索条目仍用 source:id（不被 key 字段干扰）", () => {
    let root!: renderer.ReactTestRenderer;
    act(() => {
      root = renderer.create(
        <CustomScrollView
          data={[{ id: "9", source: "s1", title: "搜索结果" }]}
          renderItem={renderItem}
        />,
      );
    });
    const list = root.root.findByType(FlatList);
    expect(list.props.keyExtractor({ id: "9", source: "s1" }, 0)).toBe("s1:9");
  });
});
