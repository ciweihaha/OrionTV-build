// 回归（第27轮）：列表已有数据时，后台刷新置 loading / 刷新失败置 error，
// 不能把屏上旧卡片整屏换成转圈/报错。收藏页每次聚焦都 fetchFavorites
// （loading=true），原来每次返回收藏页列表先消失转圈再回来；搜索第二个词
// 时同理（search.tsx 注释本意是保留旧卡片、只在底部转，实际被全屏挡住）。
// 无数据时仍要全屏转圈/报错，否则首屏空白。
import * as React from "react";
import renderer, { act } from "react-test-renderer";
import { Text } from "react-native";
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

const data = [
  { id: "1", source: "s1", title: "旧卡片甲" },
  { id: "2", source: "s1", title: "旧卡片乙" },
];
const renderItem = ({ item }: { item: any }) => <Text>{item.title}</Text>;

function texts(root: renderer.ReactTestRenderer): string[] {
  return root.root
    .findAllByType(Text)
    .map((n) => n.props.children)
    .filter((c) => typeof c === "string");
}

describe("CustomScrollView 有旧数据时刷新不全屏", () => {
  it("有数据 + loading：旧卡片仍在，不被全屏转圈顶掉", () => {
    let root!: renderer.ReactTestRenderer;
    act(() => {
      root = renderer.create(
        <CustomScrollView data={data} renderItem={renderItem} loading />,
      );
    });
    expect(texts(root)).toContain("旧卡片甲");
    expect(texts(root)).toContain("旧卡片乙");
  });

  it("有数据 + error：旧卡片仍在，不被全屏报错顶掉", () => {
    let root!: renderer.ReactTestRenderer;
    act(() => {
      root = renderer.create(
        <CustomScrollView data={data} renderItem={renderItem} error="刷新失败" />,
      );
    });
    expect(texts(root)).toContain("旧卡片甲");
    expect(texts(root)).not.toContain("刷新失败");
  });

  it("无数据 + error：仍显示报错（首屏失败不能空白）", () => {
    let root!: renderer.ReactTestRenderer;
    act(() => {
      root = renderer.create(
        <CustomScrollView data={[]} renderItem={renderItem} error="加载失败" />,
      );
    });
    expect(texts(root)).toContain("加载失败");
  });

  it("无数据 + 无 loading/error：显示空提示", () => {
    let root!: renderer.ReactTestRenderer;
    act(() => {
      root = renderer.create(
        <CustomScrollView data={[]} renderItem={renderItem} emptyMessage="暂无收藏" />,
      );
    });
    expect(texts(root)).toContain("暂无收藏");
  });
});
