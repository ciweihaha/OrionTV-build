// 回归（第28轮）：搜索第二个词失败时，旧结果不能被整屏报错顶掉。
// 第27轮修了 CustomScrollView（有数据时 error 不全屏）和搜索的
// loading 分支，但 search.tsx 的渲染分支仍是 `error || results.length===0`
// 就走报错+历史屏：第二词搜索失败（超时/服务器报错）时，屏上旧卡片
// 全部消失、只剩报错和历史，用户没法继续点旧结果。失败时应保留旧
// 卡片、只在列表上方提示这次失败。
import React from "react";
import TestRenderer, { act } from "react-test-renderer";
import { Text, TextInput } from "react-native";
import SearchScreen from "@/app/search";
import { api } from "@/services/api";

jest.mock("@/services/api", () => ({
  api: {
    searchVideos: jest.fn(),
    baseURL: "https://example.com",
  },
}));

jest.mock("@/services/storage", () => ({
  SearchHistoryManager: {
    get: jest.fn(async () => []),
    add: jest.fn(async () => undefined),
    clear: jest.fn(async () => undefined),
  },
}));

jest.mock("@/stores/remoteControlStore", () => ({
  useRemoteControlStore: () => ({
    showModal: jest.fn(),
    lastMessage: null,
    lastMessageAt: 0,
    targetPage: null,
    clearMessage: jest.fn(),
  }),
}));

jest.mock("@/stores/settingsStore", () => ({
  useSettingsStore: (selector: (s: any) => any) =>
    selector({ remoteInputEnabled: false }),
}));

jest.mock("expo-router", () => ({
  useRouter: () => ({ push: jest.fn() }),
  useFocusEffect: (cb: () => void | (() => void)) => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const React = require("react");
    React.useEffect(() => {
      const cleanup = cb();
      return typeof cleanup === "function" ? cleanup : undefined;
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
  },
}));

jest.mock("@/hooks/useResponsiveLayout", () => ({
  useResponsiveLayout: () => ({
    deviceType: "tablet",
    columns: 3,
    cardWidth: 200,
    cardHeight: 300,
    spacing: 16,
    isPortrait: false,
    screenWidth: 1280,
    screenHeight: 800,
  }),
}));

jest.mock("@/utils/ResponsiveStyles", () => ({
  getCommonResponsiveStyles: () => ({ container: {}, center: {} }),
}));

jest.mock("@/components/VideoCard", () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const React = require("react");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { Text } = require("react-native");
  return {
    __esModule: true,
    default: ({ title }: { title: string }) => <Text>{title}</Text>,
  };
});

jest.mock("@/components/RemoteControlModal", () => ({
  RemoteControlModal: () => null,
}));

jest.mock("@/components/navigation/ResponsiveNavigation", () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

jest.mock("@/components/navigation/ResponsiveHeader", () => ({
  __esModule: true,
  default: () => null,
}));

jest.mock("@/components/PinyinKeyboard", () => ({
  PinyinKeyboard: () => null,
}));

jest.mock("lucide-react-native", () => ({
  Search: () => null,
  QrCode: () => null,
}));

const mockSearchVideos = api.searchVideos as jest.Mock;

function texts(root: TestRenderer.ReactTestRenderer): string[] {
  return root.root
    .findAllByType(Text)
    .map((n) => n.props.children)
    .filter((c) => typeof c === "string");
}

async function submitSearch(root: TestRenderer.ReactTestRenderer, term: string) {
  const input = root.root.findByType(TextInput);
  act(() => {
    input.props.onChangeText(term);
  });
  act(() => {
    input.props.onSubmitEditing();
  });
  // 防抖 300ms + 请求 promise 落定
  await act(async () => {
    jest.advanceTimersByTime(300);
  });
  await act(async () => {});
}

describe("搜索第二词失败保留旧结果", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("第二词搜索失败：旧卡片仍在，失败提示同时可见", async () => {
    mockSearchVideos.mockResolvedValueOnce({
      results: [
        {
          id: 1,
          title: "旧结果甲",
          poster: "",
          episodes: [],
          source: "源A",
          source_name: "源A",
          year: "2024",
        },
      ],
    });
    mockSearchVideos.mockRejectedValueOnce(new Error("REQUEST_TIMEOUT"));

    let root!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      root = TestRenderer.create(<SearchScreen />);
    });

    await submitSearch(root, "第一词");
    expect(texts(root)).toContain("旧结果甲");

    await submitSearch(root, "第二词");
    // 旧代码：error 分支整屏顶掉列表，旧卡片消失。
    expect(texts(root)).toContain("旧结果甲");
    expect(texts(root)).toContain("搜索超时，服务器响应太慢，请稍后重试");
  });

  it("首搜失败（无旧结果）：仍显示报错，不空白", async () => {
    mockSearchVideos.mockRejectedValueOnce(new Error("REQUEST_TIMEOUT"));

    let root!: TestRenderer.ReactTestRenderer;
    await act(async () => {
      root = TestRenderer.create(<SearchScreen />);
    });

    await submitSearch(root, "唯一词");
    expect(texts(root)).toContain("搜索超时，服务器响应太慢，请稍后重试");
  });
});
