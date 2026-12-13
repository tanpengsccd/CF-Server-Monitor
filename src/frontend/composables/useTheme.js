import { ref, getCurrentScope, onScopeDispose } from "vue";
import { STORAGE } from "../utils/constants";

const STORAGE_KEY = STORAGE.THEME_PREFERENCE;
const themeChangeCallbacks = new Set();

const currentTheme = ref("auto");
let defaultTheme = "auto";

const normalizeTheme = (theme, fallback = "auto") => {
  const value = String(theme || "").trim().toLowerCase();
  if (value === "dark" || value === "light" || value === "auto") {
    return value;
  }
  return fallback === "dark" || fallback === "light" ? fallback : "auto";
};

// 跟随系统明暗偏好:浏览器/系统为暗色时返回 dark,否则返回 light
const getSystemTheme = () => {
  if (typeof window !== "undefined" && window.matchMedia) {
    return window.matchMedia("(prefers-color-scheme: dark)").matches
      ? "dark"
      : "light";
  }
  return "dark";
};

const resolveTheme = (theme) => {
  if (theme === "auto") {
    return getSystemTheme();
  }
  return theme;
};

const applyTheme = (theme) => {
  const resolved = resolveTheme(theme);
  document.documentElement.style.colorScheme = resolved;
  const lock = document.head.querySelector('meta[name="darkreader-lock"]');
  if (resolved === "dark" && !lock) {
    const meta = document.createElement("meta");
    meta.name = "darkreader-lock";
    document.head.appendChild(meta);
  } else if (resolved === "light") lock?.remove();
  document.body.classList.remove("dark", "light");
  if (resolved !== "dark") {
    document.body.classList.add(resolved);
  }
  themeChangeCallbacks.forEach((cb) => cb(resolved));
};

// 模块级媒体查询监听器:仅注册一次,系统明暗变化且处于 auto 模式时实时切换
let systemThemeMediaQuery = null;
let systemThemeListener = null;
const ensureSystemThemeListener = () => {
  if (
    systemThemeMediaQuery ||
    typeof window === "undefined" ||
    !window.matchMedia
  ) {
    return;
  }
  systemThemeMediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
  systemThemeListener = () => {
    if (currentTheme.value === "auto") {
      applyTheme("auto");
    }
  };
  // 兼容旧版 Safari:addListener 已废弃但部分浏览器仍需
  if (systemThemeMediaQuery.addEventListener) {
    systemThemeMediaQuery.addEventListener("change", systemThemeListener);
  } else if (systemThemeMediaQuery.addListener) {
    systemThemeMediaQuery.addListener(systemThemeListener);
  }
};
ensureSystemThemeListener();

const readPreference = () => {
  try { return normalizeTheme(localStorage.getItem(STORAGE_KEY), defaultTheme); }
  catch { return defaultTheme; }
};

const syncPreference = () => {
  currentTheme.value = readPreference();
  applyTheme(currentTheme.value);
};

if (typeof window !== "undefined" && typeof document !== "undefined") {
  if (document.body) syncPreference();
  else document.addEventListener("DOMContentLoaded", syncPreference, { once: true });
  window.addEventListener("storage", event => {
    if (event.key === STORAGE_KEY || event.key === null) syncPreference();
  });
}

export const useTheme = () => {
  const getPreferredTheme = () => {
    return readPreference();
  };

  const setTheme = (theme) => {
    const normalizedTheme = normalizeTheme(theme);
    try { localStorage.setItem(STORAGE_KEY, normalizedTheme); } catch {}
    currentTheme.value = normalizedTheme;
    applyTheme(normalizedTheme);
  };

  const toggleTheme = () => {
    const themes = ["dark", "light", "auto"];
    const currentIndex = themes.indexOf(currentTheme.value);
    const nextIndex = (currentIndex + 1) % themes.length;
    setTheme(themes[nextIndex]);
    return themes[nextIndex];
  };

  const initTheme = () => {
    const saved = getPreferredTheme();
    currentTheme.value = saved;
    applyTheme(saved);
  };

  const onThemeChange = (callback) => {
    themeChangeCallbacks.add(callback);
    const dispose = () => themeChangeCallbacks.delete(callback);
    if (getCurrentScope()) onScopeDispose(dispose);
    return dispose;
  };

  return {
    currentTheme,
    setTheme,
    getPreferredTheme,
    applyTheme,
    toggleTheme,
    initTheme,
    onThemeChange,
  };
};

export const applyDefaultTheme = (theme) => {
  defaultTheme = normalizeTheme(theme);
  const effectiveTheme = readPreference();
  currentTheme.value = effectiveTheme;
  applyTheme(effectiveTheme);
};

export default useTheme;
