import React, { useState, useRef, useEffect, useCallback } from "react";
import { View, TextInput, StyleSheet, Alert, Keyboard, TouchableOpacity } from "react-native";
import type { TextInputInstance } from "react-native";
import { ThemedView } from "@/components/ThemedView";
import { ThemedText } from "@/components/ThemedText";
import VideoCard from "@/components/VideoCard";
import VideoLoadingAnimation from "@/components/VideoLoadingAnimation";
import { api, SearchResult } from "@/services/api";
import { Search, QrCode } from "lucide-react-native";
import { StyledButton } from "@/components/StyledButton";
import { useRemoteControlStore } from "@/stores/remoteControlStore";
import { RemoteControlModal } from "@/components/RemoteControlModal";
import { useSettingsStore } from "@/stores/settingsStore";
import { useRouter, useFocusEffect } from "expo-router";
import { SearchHistoryManager } from "@/services/storage";
import { Colors } from "@/constants/Colors";
import CustomScrollView from "@/components/CustomScrollView";
import { useResponsiveLayout } from "@/hooks/useResponsiveLayout";
import { getCommonResponsiveStyles } from "@/utils/ResponsiveStyles";
import ResponsiveNavigation from "@/components/navigation/ResponsiveNavigation";
import ResponsiveHeader from "@/components/navigation/ResponsiveHeader";
import { DeviceUtils } from "@/utils/DeviceUtils";
import { Logger } from '@/utils/Logger';
import { PinyinKeyboard } from "@/components/PinyinKeyboard";
import { commitFirstCandidate } from "@/utils/pinyinInput";
import { createSearchResultCache } from "@/utils/searchResultCache";

const logger = Logger.withTag('SearchScreen');

// 搜索结果短 TTL 内存缓存：同一服务器同一关键词 5 分钟内重复搜直接返回，
// 不再扇出全部源。键带服务器地址（见 utils/searchResultCache）：换服务器
// 后不串旧服务器结果。
const searchResultCache = createSearchResultCache<SearchResult>(5 * 60 * 1000, 50);

export default function SearchScreen() {
  const [keyword, setKeyword] = useState("");
  // TV 内置拼音键盘正在拼的拼音缓冲（未上屏的字母），展示在输入框里；
  // 只有 TV 用（手机/平板走系统输入法）。
  const [pinyinBuffer, setPinyinBuffer] = useState("");
  const [results, setResults] = useState<SearchResult[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [searchHistory, setSearchHistory] = useState<string[]>([]);
  const textInputRef = useRef<TextInputInstance>(null);
  const [isInputFocused, setIsInputFocused] = useState(false);
  const { showModal: showRemoteModal, lastMessage, lastMessageAt, targetPage, clearMessage } = useRemoteControlStore();
  const remoteInputEnabled = useSettingsStore((s) => s.remoteInputEnabled);
  const router = useRouter();

  // 搜索历史（V1.5）：进入页面时加载
  useFocusEffect(
    useCallback(() => {
      SearchHistoryManager.get().then(setSearchHistory).catch(() => {});
    }, [])
  );

  // 响应式布局配置
  const responsiveConfig = useResponsiveLayout();
  const commonStyles = getCommonResponsiveStyles(responsiveConfig);
  const { deviceType, spacing } = responsiveConfig;

  // 搜索防抖：防止远程输入连续触发或用户快速重复点击产生大量请求
  const searchDebounceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 进行中的搜索请求：新搜索到来时取消上一次，而不是丢弃新搜索；
  // 组件卸载时同样取消，避免请求完成后还往已卸载的组件写状态。
  const searchAbortController = useRef<AbortController | null>(null);
  // 搜索序号：只有最新一次搜索能关掉 loading，避免被取消的旧搜索把新搜索的
  // loading 状态误关掉。
  const searchSeqRef = useRef(0);
  // 被防抖顶掉的上一次 handleSearch 调用：它的 promise 也要 resolve，
  // 否则调用方（如果 await）会永远等下去
  const pendingResolveRef = useRef<(() => void) | null>(null);

  // 搜索历史增量更新：add 内部已去重并置顶（最新 20 条），本地 state 直接按
  // 同一规则拼，不必整份重读（原来 add 后又 get 全量再 set）
  const recordSearchHistory = useCallback((term: string) => {
    const t = term.trim();
    if (!t) return;
    SearchHistoryManager.add(term)
      .then(() => setSearchHistory((prev) => [t, ...prev.filter((k) => k !== t)].slice(0, 20)))
      .catch(() => {});
  }, []);

  const handleSearch = async (searchText?: string) => {
    // 防抖 300ms
    if (searchDebounceTimer.current) {
      clearTimeout(searchDebounceTimer.current);
      pendingResolveRef.current?.();
      pendingResolveRef.current = null;
    }

    return new Promise<void>((resolve) => {
      pendingResolveRef.current = resolve;
      searchDebounceTimer.current = setTimeout(async () => {
        pendingResolveRef.current = null;
        const term = typeof searchText === "string" ? searchText : keyword;
        if (!term.trim()) {
          Keyboard.dismiss();
          // 空关键词等于没搜：清掉上一轮的结果和报错，别让旧卡片/旧报错
          // 留在空输入框下面误导人。先取消在飞的搜索并 bump seq：不取消
          // 的话旧搜索完成时 seq 守卫放行，旧结果会复活、loading 一直转到它完成。
          searchAbortController.current?.abort();
          ++searchSeqRef.current;
          setResults([]);
          setError(null);
          // seq 已 bump，旧搜索的 finally 不会再关 loading，这里自己关，
          // 否则空输入框下一直转圈
          setLoading(false);
          resolve();
          return;
        }
        Keyboard.dismiss();
        // 取消上一次进行中的搜索，再发起本次搜索
        searchAbortController.current?.abort();
        const controller = new AbortController();
        searchAbortController.current = controller;
        const seq = ++searchSeqRef.current;
        // 缓存命中：同一服务器同一关键词 5 分钟内重复搜，直接用上次结果，
        // 不再扇出全部源。服务器地址在发起搜索时定格：搜索途中换了服务器，
        // 结果仍记在旧服务器名下，不污染新服务器的缓存。
        const serverKey = api.baseURL;
        const cachedResults = searchResultCache.get(serverKey, term);
        if (cachedResults) {
          setResults(cachedResults);
          setError(null);
          setLoading(false);
          recordSearchHistory(term);
          resolve();
          return;
        }
        setLoading(true);
        setError(null);
        try {
          const response = await api.searchVideos(term, controller.signal);
          // 旧搜索的体读取无法被 abort 中断（RN 无流分支）：A 的体读完时
          // 用户已搜了 B，旧结果会覆盖新结果。finally 只保 loading，不保结果。
          if (seq !== searchSeqRef.current) return;
          if (response.results.length > 0) {
            setResults(response.results);
            searchResultCache.set(serverKey, term, response.results);
            // 搜索成功后记录历史（V1.5）
            recordSearchHistory(term);
          } else {
            // 空结果也要清掉旧结果，避免下次进搜索时短暂闪出上一轮的旧卡片
            setResults([]);
            setError("没有找到相关内容");
          }
        } catch (err) {
          // 被新搜索或卸载取消的请求不算失败：静默处理，不显示错误
          //（与 stores/detailStore.ts 的 AbortError 处理一致）。
          if (err instanceof Error && err.name === "AbortError") {
            return;
          }
          // 旧搜索的错误也不写给新搜索：同上，体读取阶段的旧请求取消不掉
          if (seq !== searchSeqRef.current) return;
          // 把真实原因显示出来，不再统一吞成一句话：超时、未配服务器、登录过期、
          // 服务端报错各有各的提示，方便定位是应用问题还是服务器问题。
          const msg = err instanceof Error ? err.message : "";
          if (msg.includes("API_URL_NOT_SET")) {
            setError("未配置服务器地址，请先在设置里填写服务器");
          } else if (msg.includes("BODY_TIMEOUT_BREAKER_OPEN")) {
            setError("搜索连续超时，60 秒后再试");
          } else if (msg.includes("REQUEST_TIMEOUT") || msg.includes("RESPONSE_TIMEOUT")) {
            setError("搜索超时，服务器响应太慢，请稍后重试");
          } else if (msg.includes("UNAUTHORIZED")) {
            setError("登录已过期，请重新登录");
          } else if (msg.includes("RESPONSE_TOO_LARGE")) {
            setError("搜索结果太多，请换个更具体的关键词");
          } else if (msg.includes("HTTP error! status:")) {
            setError("服务器报错，请稍后重试");
          } else {
            setError("搜索失败，请稍后重试。");
          }
          logger.info("Search failed:", err);
        } finally {
          // 只有最新一次搜索能关 loading；被取消的旧搜索不碰新搜索的状态
          if (seq === searchSeqRef.current) {
            setLoading(false);
          }
          resolve();
        }
      }, 300);
    });
  };

  useEffect(() => {
    if (lastMessage && targetPage === 'search') {
      logger.debug("Received remote input:", lastMessage);
      // 消息原样使用：之前这里 split("_")[0] 会把含下划线的搜索词截断
      // （如下划线分隔的时间戳后缀根本不存在于这条链路）；重复消息靠 lastMessageAt 区分
      setKeyword(lastMessage);
      handleSearch(lastMessage);
      clearMessage(); // Clear the message after processing
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastMessage, lastMessageAt, targetPage]);

  // 组件卸载时清理防抖定时器，并取消进行中的搜索请求；
  // 还在防抖窗口里的 handleSearch 调用也要 resolve，否则 await 它的
  // 调用方永远等下去（与防抖顶掉时 resolve 上一次同一道理）
  useEffect(() => {
    return () => {
      if (searchDebounceTimer.current) {
        clearTimeout(searchDebounceTimer.current);
      }
      pendingResolveRef.current?.();
      pendingResolveRef.current = null;
      searchAbortController.current?.abort();
    };
  }, []);

  // 搜索按钮：TV 拼音键盘可能还有没上屏的拼音缓冲，先把首选字上屏再搜，
  // 否则刚拼的音节会丢（只搜到已确定的字）。
  const onSearchPress = () => {
    const ch = commitFirstCandidate(pinyinBuffer);
    if (ch) {
      const kw = keyword + ch;
      setKeyword(kw);
      setPinyinBuffer("");
      handleSearch(kw);
      return;
    }
    handleSearch();
  };

  const handleHistoryPress = (term: string) => {
    setKeyword(term);
    handleSearch(term);
  };

  const clearHistory = () => {
    SearchHistoryManager.clear().then(() => setSearchHistory([])).catch(() => {});
  };

  const handleQrPress = () => {
    if (!remoteInputEnabled) {
      Alert.alert("远程输入未启用", "请先在设置页面中启用远程输入功能", [
        { text: "取消", style: "cancel" },
        { text: "去设置", onPress: () => router.push("/settings") },
      ]);
      return;
    }
    showRemoteModal('search');
  };

  // renderItem 稳定引用：CustomScrollView 已 memo（第 11 轮），内联函数会让
  // memo 每渲染都失效；只依赖模块单例 api，空依赖即可
  const renderItem = useCallback(({ item, ref }: { item: SearchResult; index: number; ref?: React.Ref<any> }) => (
    <VideoCard
      ref={ref}
      id={item.id.toString()}
      source={item.source}
      title={item.title}
      poster={item.poster}
      year={item.year}
      sourceName={item.source_name}
      api={api}
    />
  ), []);

  // 动态样式
  const dynamicStyles = createResponsiveStyles(deviceType, spacing);

  const renderSearchContent = () => (
    <>
      <View style={dynamicStyles.searchContainer}>
        {deviceType === 'tv' ? (
          // TV：不用系统输入法（只有英文、没有中文切换），改用内置拼音键盘。
          // 这里只做展示（关键词 + 正在拼的拼音缓冲，缓冲用浅色区分），
          // 不渲染 TextInput，避免聚焦后又弹出系统英文键盘。
          <View
            style={[
              dynamicStyles.inputContainer,
              {
                borderColor: isInputFocused ? Colors.dark.primary : "transparent",
              },
            ]}
          >
            <View style={dynamicStyles.tvInputTextRow}>
              <ThemedText style={dynamicStyles.inputText} numberOfLines={1}>
                {keyword || (!pinyinBuffer ? "搜索电影、剧集..." : "")}
              </ThemedText>
              {pinyinBuffer ? (
                <ThemedText style={dynamicStyles.bufferText} numberOfLines={1}>{pinyinBuffer}</ThemedText>
              ) : null}
            </View>
          </View>
        ) : (
          <TouchableOpacity
            activeOpacity={1}
            style={[
              dynamicStyles.inputContainer,
              {
                borderColor: isInputFocused ? Colors.dark.primary : "transparent",
              },
            ]}
            onPress={() => textInputRef.current?.focus()}
          >
            <TextInput
              ref={textInputRef}
              style={dynamicStyles.input}
              placeholder="搜索电影、剧集..."
              placeholderTextColor="#888"
              value={keyword}
              onChangeText={setKeyword}
              onSubmitEditing={onSearchPress}
              onFocus={() => setIsInputFocused(true)}
              onBlur={() => setIsInputFocused(false)}
              returnKeyType="search"
            />
          </TouchableOpacity>
        )}
        <StyledButton style={dynamicStyles.searchButton} onPress={onSearchPress}>
          <Search size={deviceType === 'mobile' ? 20 : 24} color="white" />
        </StyledButton>
        {deviceType !== 'mobile' && (
          <StyledButton style={dynamicStyles.qrButton} onPress={handleQrPress}>
            <QrCode size={deviceType === 'tv' ? 24 : 20} color="white" />
          </StyledButton>
        )}
      </View>

      {/* TV 内置拼音键盘：输拼音、选中文上屏；手机/平板走系统输入法，不显示 */}
      {deviceType === 'tv' && (
        <PinyinKeyboard
          keyword={keyword}
          onKeywordChange={setKeyword}
          buffer={pinyinBuffer}
          onBufferChange={setPinyinBuffer}
          onSearch={(kw) => handleSearch(kw)}
        />
      )}

      {/* 有旧结果时不全屏转圈：旧卡片留着、只在底部转（下面 loadingMore），
          搜第二个词不再白屏闪一下；只有首搜无结果时才全屏动画 */}
      {loading && results.length === 0 ? (
        <VideoLoadingAnimation showProgressBar={false} />
      ) : results.length === 0 ? (
        <View style={[commonStyles.center, { flex: 1 }]}>
          {/* 搜索历史（V1.5）：无结果时展示，TV 遥控器打字成本高 */}
          {searchHistory.length > 0 && (
            <View style={dynamicStyles.historyContainer}>
              <View style={dynamicStyles.historyHeader}>
                <ThemedText style={dynamicStyles.historyTitle}>搜索历史</ThemedText>
                <TouchableOpacity onPress={clearHistory} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}>
                  <ThemedText style={dynamicStyles.historyClear}>清空</ThemedText>
                </TouchableOpacity>
              </View>
              <View style={dynamicStyles.historyChips}>
                {searchHistory.map((term) => (
                  <TouchableOpacity
                    key={term}
                    style={dynamicStyles.historyChip}
                    onPress={() => handleHistoryPress(term)}
                  >
                    <ThemedText style={dynamicStyles.historyChipText} numberOfLines={1}>{term}</ThemedText>
                  </TouchableOpacity>
                ))}
              </View>
            </View>
          )}
          {error && <ThemedText style={dynamicStyles.errorText}>{error}</ThemedText>}
        </View>
      ) : (
        <>
          {/* 第二词搜索失败时旧卡片保留（下面列表不卸），失败原因在列表
              上方提示一行：原来 error 直接走整屏报错分支，旧结果全没了 */}
          {error && (
            <ThemedText style={[dynamicStyles.errorText, { marginBottom: spacing / 2 }]}>
              {error}
            </ThemedText>
          )}
          <CustomScrollView
            data={results}
            renderItem={renderItem}
            // 有旧结果时不全屏转圈：旧卡片留着，只在底部转（loadingMore），
            // 搜第二个词时不再白屏闪一下
            loading={loading && results.length === 0}
            loadingMore={loading && results.length > 0}
            error={error}
            emptyMessage="输入关键词开始搜索"
          />
        </>
      )}
      <RemoteControlModal />
    </>
  );

  const content = (
    <ThemedView style={[commonStyles.container, dynamicStyles.container]}>
      {renderSearchContent()}
    </ThemedView>
  );

  // 根据设备类型决定是否包装在响应式导航中
  if (deviceType === 'tv') {
    return content;
  }

  return (
    <ResponsiveNavigation>
      <ResponsiveHeader title="搜索" showBackButton />
      {content}
    </ResponsiveNavigation>
  );
}

const createResponsiveStyles = (deviceType: string, spacing: number) => {
  const isMobile = deviceType === 'mobile';
  const minTouchTarget = DeviceUtils.getMinTouchTargetSize();

  return StyleSheet.create({
    container: {
      flex: 1,
      paddingTop: deviceType === 'tv' ? 50 : 0,
    },
    searchContainer: {
      flexDirection: "row",
      paddingHorizontal: spacing,
      marginBottom: spacing,
      alignItems: "center",
      paddingTop: isMobile ? spacing / 2 : 0,
    },
    inputContainer: {
      flex: 1,
      height: isMobile ? minTouchTarget : 50,
      backgroundColor: "#2c2c2e",
      borderRadius: isMobile ? 8 : 8,
      marginRight: spacing / 2,
      borderWidth: 2,
      borderColor: "transparent",
      justifyContent: "center",
    },
    input: {
      flex: 1,
      paddingHorizontal: spacing,
      color: "white",
      fontSize: isMobile ? 16 : 18,
    },
    // TV 输入框展示行：关键词 + 正在拼的拼音缓冲（缓冲用浅蓝色区分，表示还没上屏）
    tvInputTextRow: {
      flex: 1,
      flexDirection: "row",
      alignItems: "center",
      paddingHorizontal: spacing,
    },
    inputText: {
      color: "white",
      fontSize: 18,
    },
    bufferText: {
      color: "#8ab4ff",
      fontSize: 18,
    },
    searchButton: {
      width: isMobile ? minTouchTarget : 50,
      height: isMobile ? minTouchTarget : 50,
      justifyContent: "center",
      alignItems: "center",
      borderRadius: isMobile ? 8 : 8,
      marginRight: deviceType !== 'mobile' ? spacing / 2 : 0,
    },
    qrButton: {
      width: isMobile ? minTouchTarget : 50,
      height: isMobile ? minTouchTarget : 50,
      justifyContent: "center",
      alignItems: "center",
      borderRadius: isMobile ? 8 : 8,
    },
    errorText: {
      color: "red",
      fontSize: isMobile ? 14 : 16,
      textAlign: "center",
    },
    historyContainer: {
      width: "100%",
      paddingHorizontal: spacing,
    },
    historyHeader: {
      flexDirection: "row",
      justifyContent: "space-between",
      alignItems: "center",
      marginBottom: spacing / 2,
    },
    historyTitle: {
      fontSize: isMobile ? 15 : 16,
      fontWeight: "bold",
      color: "#ccc",
    },
    historyClear: {
      fontSize: 13,
      color: "#888",
    },
    historyChips: {
      flexDirection: "row",
      flexWrap: "wrap",
      gap: spacing / 3,
    },
    historyChip: {
      flexDirection: "row",
      alignItems: "center",
      gap: 4,
      backgroundColor: "#2c2c2e",
      borderRadius: 16,
      paddingVertical: isMobile ? minTouchTarget / 5 : 8,
      paddingHorizontal: spacing / 2,
      maxWidth: "48%",
    },
    historyChipText: {
      fontSize: isMobile ? 13 : 14,
      color: "#ddd",
    },
  });
};
