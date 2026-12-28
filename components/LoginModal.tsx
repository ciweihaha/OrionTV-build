import React, { useState, useRef, useEffect } from "react";
import { Modal, View, TextInput, StyleSheet, ActivityIndicator, Alert, Keyboard, BackHandler } from "react-native";
import type { TextInputInstance } from "react-native";
import { usePathname } from "expo-router";
import Toast from "react-native-toast-message";
import useAuthStore from "@/stores/authStore";
import { useSettingsStore } from "@/stores/settingsStore";
import useHomeStore from "@/stores/homeStore";
import { api } from "@/services/api";
import { LoginCredentialsManager } from "@/services/storage";
import { Logger } from "@/utils/Logger";
import { ThemedView } from "./ThemedView";
import { ThemedText } from "./ThemedText";
import { StyledButton } from "./StyledButton";

const logger = Logger.withTag("LoginModal");

// 明文 HTTP 登录风险提示（M2）：同一会话内只提示一次，模块级标记，
// Modal 反复打开也不重复弹
let httpWarningShown = false;

/** 是否为非 localhost 的明文 http 地址：凭据会以明文传输，局域网可嗅探 */
function isInsecureHttpUrl(url: string): boolean {
  const match = /^http:\/\/([^/:?#]+)/i.exec(url.trim());
  if (!match) return false;
  const host = match[1].toLowerCase();
  return host !== "localhost" && host !== "127.0.0.1" && host !== "[::1]" && !host.endsWith(".localhost");
}

const LoginModal = () => {
  const { isLoginModalVisible, hideLoginModal, checkLoginStatus } = useAuthStore();
  const { serverConfig, apiBaseUrl } = useSettingsStore();
  const { refreshPlayRecords } = useHomeStore();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const usernameInputRef = useRef<TextInputInstance>(null);
  const passwordInputRef = useRef<TextInputInstance>(null);
  const pathname = usePathname();
  const isSettingsPage = pathname.includes("settings");

  const [isModalReady, setIsModalReady] = useState(false);

  // Load saved credentials when modal opens
  useEffect(() => {
    if (isLoginModalVisible && !isSettingsPage) {
            // 先确保键盘状态清理
      Keyboard.dismiss();

      const loadCredentials = async () => {
        const savedCredentials = await LoginCredentialsManager.get();
        if (savedCredentials) {
          setUsername(savedCredentials.username);
          setPassword(savedCredentials.password);
        }
      };
      loadCredentials();

      // 延迟设置 Modal 就绪状态
      const readyTimeout = setTimeout(() => {
        setIsModalReady(true);
      }, 300);

      return () => {
        clearTimeout(readyTimeout);
        setIsModalReady(false);
      };
    }
  }, [isLoginModalVisible, isSettingsPage]);

  // Focus management with better TV remote handling
  useEffect(() => {
    if (isModalReady && isLoginModalVisible && !isSettingsPage) {
      const isUsernameVisible = !!serverConfig && serverConfig.StorageType !== "localstorage";

      // Use a small delay to ensure the modal is fully rendered
      const focusTimeout = setTimeout(() => {
        if (isUsernameVisible) {
          usernameInputRef.current?.focus();
        } else {
          passwordInputRef.current?.focus();
        }
      }, 300);

      return () => clearTimeout(focusTimeout);
    }
  }, [isModalReady, isLoginModalVisible, serverConfig, isSettingsPage]);

  // 清理 effect - 确保 Modal 关闭时清理所有状态
  useEffect(() => {
    return () => {
      Keyboard.dismiss();
      setIsModalReady(false);
    };
  }, []);

  // 取消/先逛逛：关框先逛，未登录不挡直播/点播；之后不自动再弹
  // （authStore 只由 showLoginModal 手动打开），需要时点首页登录入口
  const handleDismiss = () => {
    Keyboard.dismiss();
    setIsModalReady(false);
    hideLoginModal();
  };

  // 返回键关闭：Modal 的 onRequestClose 在电视上不一定送达（焦点在
  // 输入框/软键盘时常被吞），再挂 BackHandler 兜底；登录请求在飞时
  // 不关，避免关框后成功 Toast/状态更新落在已离开的界面上
  useEffect(() => {
    if (!isLoginModalVisible || isSettingsPage) return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      if (!isLoading) handleDismiss();
      return true;
    });
    return () => sub.remove();
    // handleDismiss 只读稳定的 setter/hideLoginModal，不必入依赖
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLoginModalVisible, isSettingsPage, isLoading]);

  const handleLogin = async () => {
    // 登录请求在飞时再按键盘 Go（密码框 onSubmitEditing 直接调这里，
    // 绕过按钮的 disabled={isLoading}）会并发两次 api.login。这里挡住重复提交。
    if (isLoading) return;
    const isLocalStorage = !serverConfig || serverConfig.StorageType === "localstorage";
    if (!password || (!isLocalStorage && !username)) {
      Toast.show({ type: "error", text1: "请输入用户名和密码" });
      return;
    }
    // 明文 HTTP 登录风险提示（M2）：非 localhost 的 http:// 下用户名/密码以明文
    // JSON 发送，同一局域网攻击者可嗅探；同一会话内只提示一次，用户确认后继续
    if (!httpWarningShown && isInsecureHttpUrl(api.baseURL)) {
      const confirmed = await new Promise<boolean>((resolve) => {
        Alert.alert(
          "明文连接风险",
          "当前服务器使用未加密的 HTTP 连接，登录的用户名和密码将以明文传输，同一局域网内的其他设备可能窃听到。建议为服务器配置 HTTPS（详见 docs/security-notes.md）。是否仍要继续登录？",
          [
            { text: "取消", style: "cancel", onPress: () => resolve(false) },
            {
              text: "仍要登录",
              onPress: () => {
                httpWarningShown = true;
                resolve(true);
              },
            },
          ],
        );
      });
      if (!confirmed) return;
    }
    setIsLoading(true);
    try {
      // 登录接口返回 200 + {ok: false} 时不抛错：必须先判结果，
      // 否则密码错了也会接着存错凭据、弹“登录成功”、关掉登录框，
      // 下次 401 又用错凭据自动重登，等于白登一次
      const result = await api.login(isLocalStorage ? undefined : username, password);
      if (!result || !result.ok) {
        Toast.show({ type: "error", text1: "登录失败", text2: "用户名或密码错误" });
        return;
      }
      await checkLoginStatus(apiBaseUrl);
      await refreshPlayRecords();

      // Save credentials on successful login
      // 保存失败不能当登录失败：登录已成功，只是下次启动无法自动登录；
      // 单独提示，继续走登录成功流程（不要让外层 catch 弹“登录失败”）。
      try {
        await LoginCredentialsManager.save({ username, password });
      } catch (saveError) {
        Toast.show({
          type: "error",
          text1: "登录成功，但保存凭据失败",
          text2: "下次启动需要重新登录",
        });
        logger.warn("Login succeeded but saving credentials failed:", saveError);
      }

      Toast.show({ type: "success", text1: "登录成功" });

      // 登录成功直接关框，不再弹免责声明（打开直播/登录后都被声明挡一次）
      hideLoginModal();
      setIsModalReady(false);
      Keyboard.dismiss();

    } catch (error) {
      Toast.show({
        type: "error",
        text1: "登录失败",
        text2: error instanceof Error ? error.message : "用户名或密码错误",
      });
    } finally {
      setIsLoading(false);
    }
  };

  // Handle navigation between inputs using returnKeyType
  const handleUsernameSubmit = () => {
    passwordInputRef.current?.focus();
  };

  return (
    <Modal
      transparent={true}
      visible={isLoginModalVisible && !isSettingsPage}
      animationType="fade"
      onRequestClose={handleDismiss}
    >
      <View style={styles.overlay}>
        <ThemedView style={styles.container}>
          <ThemedText style={styles.title}>需要登录</ThemedText>
          <ThemedText style={styles.subtitle}>服务器需要验证您的身份</ThemedText>
          {serverConfig && serverConfig.StorageType !== "localstorage" && (
            <TextInput
              ref={usernameInputRef}
              style={styles.input}
              placeholder="请输入用户名"
              placeholderTextColor="#888"
              value={username}
              onChangeText={setUsername}
              returnKeyType="next"
              onSubmitEditing={handleUsernameSubmit}
              blurOnSubmit={false}
            />
          )}
          <TextInput
            ref={passwordInputRef}
            style={styles.input}
            placeholder="请输入密码"
            placeholderTextColor="#888"
            secureTextEntry
            value={password}
            onChangeText={setPassword}
            returnKeyType="go"
            onSubmitEditing={handleLogin}
          />
          <StyledButton
            text={isLoading ? "" : "登录"}
            onPress={handleLogin}
            disabled={isLoading}
            style={styles.button}
            hasTVPreferredFocus={!serverConfig || serverConfig.StorageType === "localstorage"}
          >
            {isLoading && <ActivityIndicator color="#fff" />}
          </StyledButton>
          <StyledButton
            text="取消，先逛逛"
            variant="ghost"
            onPress={handleDismiss}
            disabled={isLoading}
            style={styles.dismissButton}
          />
        </ThemedView>
      </View>
    </Modal>
  );
};

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    backgroundColor: "rgba(0, 0, 0, 0.6)",
    justifyContent: "center",
    alignItems: "center",
  },
  container: {
    width: "80%",
    maxWidth: 400,
    padding: 24,
    borderRadius: 12,
    alignItems: "center",
  },
  title: {
    fontSize: 22,
    fontWeight: "bold",
    marginBottom: 8,
  },
  subtitle: {
    fontSize: 16,
    color: "#ccc",
    marginBottom: 20,
    textAlign: "center",
  },
  input: {
    width: "100%",
    height: 50,
    backgroundColor: "#333",
    borderRadius: 8,
    paddingHorizontal: 16,
    color: "#fff",
    fontSize: 16,
    marginBottom: 20,
    borderWidth: 1,
    borderColor: "#555",
  },
  button: {
    width: "100%",
    height: 50,
  },
  dismissButton: {
    width: "100%",
    height: 50,
    marginTop: 12,
  },
});

export default LoginModal;
